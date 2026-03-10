import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import path from "path";
import { createServer } from "http";
import { Server } from "socket.io";

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = 3000;
const JWT_SECRET = "eco-route-secret-key-2026";

// Initialize Database
const db = new Database("ecoroute.db");

// Migration: Ensure trips table has new columns
const tableInfo = db.prepare("PRAGMA table_info(trips)").all() as any[];
const columnNames = tableInfo.map(col => col.name);

if (columnNames.length > 0) {
  if (!columnNames.includes('vehicle_type')) {
    db.exec("ALTER TABLE trips ADD COLUMN vehicle_type TEXT");
  }
  if (!columnNames.includes('fuel_type')) {
    db.exec("ALTER TABLE trips ADD COLUMN fuel_type TEXT");
  }
  if (!columnNames.includes('carbon_emission')) {
    db.exec("ALTER TABLE trips ADD COLUMN carbon_emission REAL");
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    password TEXT,
    role TEXT DEFAULT 'User'
  );

  CREATE TABLE IF NOT EXISTS trips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    start_location TEXT,
    end_location TEXT,
    distance REAL,
    vehicle_type TEXT,
    fuel_type TEXT,
    eco_score INTEGER,
    carbon_emission REAL,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS drivers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER UNIQUE,
    eco_score REAL DEFAULT 0,
    trips_completed INTEGER DEFAULT 0,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS eco_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    carbon_saved REAL,
    total_trips INTEGER
  );
`);

// ... (Seed initial stats and admin remains the same)
const statsCount = db.prepare("SELECT COUNT(*) as count FROM eco_stats").get() as { count: number };
if (statsCount.count === 0) {
  db.prepare("INSERT INTO eco_stats (carbon_saved, total_trips) VALUES (?, ?)").run(0, 0);
}

const adminExists = db.prepare("SELECT * FROM users WHERE username = ?").get("admin");
if (!adminExists) {
  const hashedPassword = bcrypt.hashSync("admin123", 10);
  db.prepare("INSERT INTO users (username, password, role) VALUES (?, ?, ?)").run("admin", hashedPassword, "Admin");
}

app.use(express.json());

// Auth Middleware
const authenticateToken = (req: any, res: any, next: any) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) return res.sendStatus(401);

  jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
    if (err) return res.sendStatus(403);
    req.user = user;
    next();
  });
};

// --- Socket.io Logic ---
io.on("connection", (socket) => {
  console.log("New client connected:", socket.id);

  socket.on("join-trip", (tripId) => {
    socket.join(`trip-${tripId}`);
    console.log(`Socket ${socket.id} joined trip-${tripId}`);
  });

  socket.on("update-location", (data) => {
    const { tripId, location, userId, username } = data;
    // Broadcast location update to everyone in the trip room
    io.to(`trip-${tripId}`).emit("location-updated", {
      userId,
      username,
      location,
      timestamp: new Date()
    });
  });

  socket.on("trigger-sos", (data) => {
    const { tripId, userId, username, location, message } = data;
    // Broadcast SOS alert to everyone in the trip room
    io.to(`trip-${tripId}`).emit("sos-alert", {
      userId,
      username,
      location,
      message: message || "Emergency SOS triggered!",
      timestamp: new Date()
    });
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
  });
});

// --- API Endpoints ---

// Register
app.post("/api/auth/register", (req, res) => {
  const { username, password, role = "User" } = req.body;
  try {
    const hashedPassword = bcrypt.hashSync(password, 10);
    const result = db.prepare("INSERT INTO users (username, password, role) VALUES (?, ?, ?)").run(username, hashedPassword, role);
    res.status(201).json({ id: result.lastInsertRowid, username, role });
  } catch (error) {
    res.status(400).json({ error: "Username already exists" });
  }
});

// Login
app.post("/api/auth/login", (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as any;

  if (user && bcrypt.compareSync(password, user.password)) {
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET);
    res.json({ token, user: { id: user.id, username: user.username, role: user.role } });
  } else {
    res.status(401).json({ error: "Invalid credentials" });
  }
});

// Find Route & Calculate Eco Score
app.post("/api/routes/find", authenticateToken, (req: any, res) => {
  const { start, end, vehicleType = 'car', fuelType = 'petrol' } = req.body;
  
  // Mock distance calculation (random between 5 and 50km)
  const distance = parseFloat((Math.random() * 45 + 5).toFixed(2));
  
  // Eco Score & Carbon Emission Engine
  // Emission factors (kg CO2 per km)
  const emissionFactors: any = {
    walking: 0,
    bike: 0,
    bus: 0.05,
    car: fuelType === 'electric' ? 0.02 : (fuelType === 'diesel' ? 0.18 : 0.15)
  };

  const carbonEmission = parseFloat((distance * emissionFactors[vehicleType]).toFixed(2));
  const baselineEmission = distance * 0.15; // Baseline is a standard petrol car
  const carbonSaved = parseFloat(Math.max(0, baselineEmission - carbonEmission).toFixed(2));

  // Eco Score Logic: Higher for lower emissions and sustainable transport
  let ecoScore = 100;
  if (vehicleType === 'car') {
    if (fuelType === 'petrol') ecoScore = 60;
    else if (fuelType === 'diesel') ecoScore = 50;
    else if (fuelType === 'electric') ecoScore = 85;
  } else if (vehicleType === 'bus') {
    ecoScore = 90;
  } else if (vehicleType === 'bike' || vehicleType === 'walking') {
    ecoScore = 100;
  }

  // Adjust score by distance (shorter is better for non-walking/bike)
  if (vehicleType !== 'walking' && vehicleType !== 'bike' && distance > 20) {
    ecoScore -= 10;
  }

  const ecoRecommendation = ecoScore > 80 
    ? "Excellent choice! This is a highly sustainable way to travel."
    : "Consider using public transport or an electric vehicle to improve your eco score.";
  
  // Save trip
  const result = db.prepare("INSERT INTO trips (user_id, start_location, end_location, distance, vehicle_type, fuel_type, eco_score, carbon_emission) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(req.user.id, start, end, distance, vehicleType, fuelType, ecoScore, carbonEmission);
  const tripId = result.lastInsertRowid;

  // Update global stats
  db.prepare("UPDATE eco_stats SET carbon_saved = carbon_saved + ?, total_trips = total_trips + 1").run(carbonSaved);

  // Update Driver stats if applicable
  if (req.user.role === 'Driver') {
    const driver = db.prepare("SELECT * FROM drivers WHERE user_id = ?").get(req.user.id) as any;
    if (driver) {
      const newAvgScore = ((driver.eco_score * driver.trips_completed) + ecoScore) / (driver.trips_completed + 1);
      db.prepare("UPDATE drivers SET eco_score = ?, trips_completed = trips_completed + 1 WHERE user_id = ?")
        .run(newAvgScore, req.user.id);
    } else {
      db.prepare("INSERT INTO drivers (user_id, eco_score, trips_completed) VALUES (?, ?, ?)")
        .run(req.user.id, ecoScore, 1);
    }
  }

  // New Mock Data: Weather
  const weatherOptions = [
    { temp: 22, condition: "Sunny", icon: "Sun", safety: "Clear visibility, ideal for cycling.", signal: "Optimal" },
    { temp: 18, condition: "Cloudy", icon: "Cloud", safety: "Good conditions, slightly overcast.", signal: "Moderate" },
    { temp: 15, condition: "Rainy", icon: "CloudRain", safety: "Slippery roads, drive with caution.", signal: "Caution" },
    { temp: 25, condition: "Windy", icon: "Wind", safety: "Strong crosswinds possible on open roads.", signal: "Warning" }
  ];
  const weather = weatherOptions[Math.floor(Math.random() * weatherOptions.length)];

  // New Mock Data: Real-time Alerts
  const realTimeAlerts = [
    { type: "Traffic", message: "Heavy traffic at Main St intersection.", severity: "Medium" },
    { type: "Hazard", message: "Pothole reported on 5th Ave.", severity: "High" },
    { type: "Pollution", message: "High air pollution zone ahead.", severity: "Low" }
  ];

  // New Mock Data: Health Centers
  const healthCenters = [
    { name: "City General Hospital", lat: 51.508, lng: -0.095, type: "Hospital", icon: "Hospital" },
    { name: "Green Valley Clinic", lat: 51.502, lng: -0.085, type: "Clinic", icon: "Clinic" },
    { name: "EcoHealth Medical Center", lat: 51.512, lng: -0.105, type: "Medical Center", icon: "MedicalCenter" }
  ];

  // New Mock Data: Safety Measures
  const safetyMeasures = [
    "Wear your seatbelt at all times.",
    "Maintain a safe following distance.",
    "Check tire pressure for optimal fuel efficiency.",
    "Avoid sudden acceleration to save energy."
  ];

  res.json({
    id: tripId,
    start,
    end,
    distance,
    ecoScore,
    carbonSaved,
    weather,
    healthCenters,
    safetyMeasures,
    realTimeAlerts,
    route: [
      [51.505, -0.09],
      [51.5055, -0.091],
      [51.506, -0.092],
      [51.5065, -0.093],
      [51.507, -0.094],
      [51.5075, -0.0945],
      [51.508, -0.095],
      [51.5085, -0.096],
      [51.509, -0.097],
      [51.5095, -0.098],
      [51.51, -0.1],
      [51.5105, -0.102],
      [51.511, -0.104],
      [51.5115, -0.106],
      [51.512, -0.108]
    ]
  });
});

// Dashboard Stats
app.get("/api/dashboard/stats", authenticateToken, (req: any, res) => {
  const userTrips = db.prepare("SELECT * FROM trips WHERE user_id = ? ORDER BY timestamp DESC").all(req.user.id) as any[];
  const stats = db.prepare(`
    SELECT 
      SUM(distance) as totalDistance, 
      AVG(eco_score) as avgEcoScore,
      SUM(MAX(0, (distance * 0.15) - carbon_emission)) as carbonSaved
    FROM trips 
    WHERE user_id = ?
  `).get(req.user.id) as any;

  res.json({
    trips: userTrips,
    totalTrips: userTrips.length,
    totalDistance: stats.totalDistance || 0,
    avgEcoScore: Math.round(stats.avgEcoScore || 0),
    carbonSaved: parseFloat((stats.carbonSaved || 0).toFixed(2))
  });
});

// Trip History
app.get("/api/trips/history", authenticateToken, (req: any, res) => {
  const trips = db.prepare("SELECT * FROM trips WHERE user_id = ? ORDER BY timestamp DESC").all(req.user.id);
  res.json(trips);
});

// Leaderboard
app.get("/api/leaderboard", (req, res) => {
  const leaderboard = db.prepare(`
    SELECT u.username, SUM(t.eco_score) as total_eco_score, SUM(MAX(0, (t.distance * 0.15) - t.carbon_emission)) as carbon_saved
    FROM users u
    JOIN trips t ON u.id = t.user_id
    GROUP BY u.id
    ORDER BY total_eco_score DESC
    LIMIT 10
  `).all();
  res.json(leaderboard);
});

// Admin Stats
app.get("/api/admin/users", authenticateToken, (req: any, res) => {
  if (req.user.role !== 'Admin') return res.sendStatus(403);
  
  const users = db.prepare("SELECT id, username, role FROM users").all();
  const allTrips = db.prepare("SELECT t.*, u.username FROM trips t JOIN users u ON t.user_id = u.id ORDER BY t.timestamp DESC").all();
  const globalStats = db.prepare("SELECT * FROM eco_stats").get();

  res.json({
    users,
    trips: allTrips,
    globalStats
  });
});

// Delete User
app.delete("/api/admin/users/:id", authenticateToken, (req: any, res) => {
  if (req.user.role !== 'Admin') return res.sendStatus(403);
  const { id } = req.params;
  
  try {
    db.prepare("DELETE FROM trips WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM drivers WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM users WHERE id = ?").run(id);
    res.json({ message: "User and associated data deleted successfully" });
  } catch (error) {
    res.status(500).json({ error: "Failed to delete user" });
  }
});

// --- Vite Integration ---

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, "dist")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(__dirname, "dist", "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`EcoRoute Server running on http://localhost:${PORT}`);
  });
}

startServer();
