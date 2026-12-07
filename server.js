
require("dotenv").config();

const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "100kb" }));

// Serve the customer website
app.use(express.static(path.join(__dirname, "public")));

// Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "SkyNexa Air",
    message: "Flight booking server is running"
  });
});

// Validate flight search input
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) {
    return false;
  }

  const date = new Date(value + "T00:00:00Z");

  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function validAirport(code) {
  return typeof code === "string" &&
    /^[A-Z]{3}$/.test(code);
}

// Real flight search through Duffel
app.post("/api/flights/search", async (req, res) => {
  try {
    if (!process.env.DUFFEL_ACCESS_TOKEN) {
      return res.status(503).json({
        success: false,
        message: "Flight search is not configured yet."
      });
    }

    const {
      origin,
      destination,
      departureDate,
      returnDate,
      adults = 1,
      children = 0,
      infants = 0,
      tripType = "oneway",
      cabinClass = "economy"
    } = req.body || {};

    const from = String(origin || "").trim().toUpperCase();
    const to = String(destination || "").trim().toUpperCase();

    if (!validAirport(from) || !validAirport(to) || from === to) {
      return res.status(400).json({
        success: false,
        message: "Enter valid three-letter airport codes."
      });
    }

    if (!validDate(departureDate) ||
        departureDate < new Date().toISOString().slice(0, 10)) {
      return res.status(400).json({
        success: false,
        message: "Choose a valid future departure date."
      });
    }

    if (tripType !== "oneway" && tripType !== "roundtrip") {
      return res.status(400).json({
        success: false,
        message: "Invalid trip type."
      });
    }

    if (tripType === "roundtrip" &&
        (!validDate(returnDate) || returnDate <= departureDate)) {
      return res.status(400).json({
        success: false,
        message: "Return date must be after departure date."
      });
    }

    const counts = [adults, children, infants];

    if (!counts.every(n =>
      Number.isInteger(n) && n >= 0 && n <= 9
    ) || adults < 1 || adults + children + infants > 9) {
      return res.status(400).json({
        success: false,
        message: "Passenger selection is invalid. Maximum 9 passengers."
      });
    }

    const cabinClasses = [
      "economy",
      "premium_economy",
      "business",
      "first"
    ];

    if (!cabinClasses.includes(cabinClass)) {
      return res.status(400).json({
        success: false,
        message: "Invalid cabin class."
      });
    }

    const passengers = [];

    for (let i = 0; i < adults; i++) {
      passengers.push({ type: "adult" });
    }

    for (let i = 0; i < children; i++) {
      passengers.push({ type: "child" });
    }

    for (let i = 0; i < infants; i++) {
      passengers.push({ type: "infant_without_seat" });
    }

    const slices = [
      {
        origin: from,
        destination: to,
        departure_date: departureDate
      }
    ];

    if (tripType === "roundtrip") {
      slices.push({
        origin: to,
        destination: from,
        departure_date: returnDate
      });
    }

    const response = await fetch(
      "https://api.duffel.com/air/offer_requests?return_offers=true",
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${process.env.DUFFEL_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Duffel-Version": "v2"
        },
        body: JSON.stringify({
          data: {
            slices,
            passengers,
            cabin_class: cabinClass,
            max_connections: 2
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      console.error("Duffel search failed:", response.status);

      return res.status(502).json({
        success: false,
        message: "The flight provider could not complete your search. Please try again."
      });
    }

    const offers = result.data?.offers || [];

    return res.json({
      success: true,
      count: offers.length,
      offerRequestId: result.data?.id,
      offers
    });

  } catch (error) {
    console.error("Flight search error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to search flights right now."
    });
  }
});

// Payment integration will be enabled after
// verified flight orders and persistent booking storage
// have been implemented. Never accept arbitrary
// customer-supplied amounts as flight prices.

app.post("/api/payments/initialize", (req, res) => {
  return res.status(503).json({
    success: false,
    message: "Secure booking and payment integration is being configured."
  });
});

// Customer booking lookup placeholder
app.get("/api/bookings/:reference", (req, res) => {
  return res.status(503).json({
    success: false,
    message: "Booking records are not configured yet."
  });
});

// Website fallback
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Start server
app.listen(PORT, () => {
  console.log(`SkyNexa Air running on port ${PORT}`);
});
