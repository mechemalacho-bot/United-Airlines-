
require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 10000;

const ADMIN_API_KEY = process.env.ADMIN_API_KEY || "";
const DUFFEL_ACCESS_TOKEN = process.env.DUFFEL_ACCESS_TOKEN || "";

const MIN_HOUSTON_ISRAEL_FARE_USD = 2640.76;
const RATE_API = "https://open.er-api.com/v6/latest/USD";

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "skynexa-data.json");

app.use(express.json({ limit: "2mb" }));

// --------------------------------------------------
// CURRENCY SETTINGS
// --------------------------------------------------

const CURRENCIES = {
  US: "USD", NG: "NGN", GB: "GBP", IL: "ILS",
  CA: "CAD", AU: "AUD", EU: "EUR", FR: "EUR",
  DE: "EUR", IT: "EUR", ES: "EUR", NL: "EUR",
  IE: "EUR", GH: "GHS", ZA: "ZAR", KE: "KES",
  UG: "UGX", IN: "INR", AE: "AED", SA: "SAR",
  CH: "CHF", JP: "JPY", CN: "CNY", BR: "BRL",
  MX: "MXN", SG: "SGD", NZ: "NZD", TR: "TRY"
};

const CURRENCY_SYMBOLS = {
  USD: "$", NGN: "₦", GBP: "£", EUR: "€",
  ILS: "₪", CAD: "CA$", AUD: "A$", GHS: "GH₵",
  ZAR: "R", KES: "KSh", UGX: "USh", INR: "₹",
  AED: "د.إ", SAR: "﷼", CHF: "CHF", JPY: "¥",
  CNY: "¥", BRL: "R$", MXN: "MX$", SGD: "S$",
  NZD: "NZ$", TRY: "₺"
};

const ISRAEL_AIRPORTS = ["TLV", "ETM", "HFA"];

function isHoustonToIsrael(origin, destination) {
  return (
    String(origin).toUpperCase() === "IAH" &&
    ISRAEL_AIRPORTS.includes(String(destination).toUpperCase())
  );
}

function calculateFare({
  origin,
  destination,
  supplierFareUSD,
  passengers
}) {
  const count = Number(passengers);
  const supplierFare = Number(supplierFareUSD);

  if (!Number.isInteger(count) || count < 1 || count > 9) {
    throw new Error("Passengers must be between 1 and 9.");
  }

  if (!Number.isFinite(supplierFare) || supplierFare <= 0) {
    throw new Error("Invalid supplier fare.");
  }

  const minimumApplies = isHoustonToIsrael(origin, destination);

  const farePerPassenger = minimumApplies
    ? Math.max(supplierFare, MIN_HOUSTON_ISRAEL_FARE_USD)
    : supplierFare;

  return {
    origin: String(origin).toUpperCase(),
    destination: String(destination).toUpperCase(),
    passengers: count,
    currency: "USD",
    minimumApplied: minimumApplies,
    minimumPerPassengerUSD: minimumApplies
      ? MIN_HOUSTON_ISRAEL_FARE_USD
      : null,
    farePerPassengerUSD: Number(farePerPassenger.toFixed(2)),
    totalUSD: Number((farePerPassenger * count).toFixed(2))
  };
}

function getCountryCode(req) {
  return (
    req.headers["cf-ipcountry"] ||
    req.headers["x-vercel-ip-country"] ||
    req.headers["x-country-code"] ||
    "NG"
  ).toUpperCase();
}

function getCustomerCurrency(req) {
  const country = getCountryCode(req);
  return CURRENCIES[country] || "USD";
}

function formatMoney(amount, currency) {
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency
  }).format(amount);
}

// --------------------------------------------------
// DATA STORAGE
// --------------------------------------------------

function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(
      DATA_FILE,
      JSON.stringify({ flights: [], bookings: [] }, null, 2)
    );
  }
}

function readData() {
  ensureDataFile();

  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));

    return {
      flights: Array.isArray(data.flights) ? data.flights : [],
      bookings: Array.isArray(data.bookings) ? data.bookings : []
    };
  } catch (error) {
    console.error("Data file read error:", error);
    return { flights: [], bookings: [] };
  }
}

function writeData(data) {
  ensureDataFile();

  const temporaryFile = DATA_FILE + ".tmp";

  fs.writeFileSync(
    temporaryFile,
    JSON.stringify(data, null, 2)
  );

  fs.renameSync(temporaryFile, DATA_FILE);
}

ensureDataFile();

// --------------------------------------------------
// ADMIN SECURITY
// --------------------------------------------------

function requireAdmin(req, res, next) {
  if (!ADMIN_API_KEY) {
    return res.status(503).json({
      success: false,
      error: "Admin access is not configured. Add ADMIN_API_KEY in Render."
    });
  }

  const suppliedKey = req.headers["x-admin-key"];

  if (
    typeof suppliedKey !== "string" ||
    suppliedKey.length !== ADMIN_API_KEY.length ||
    !crypto.timingSafeEqual(
      Buffer.from(suppliedKey),
      Buffer.from(ADMIN_API_KEY)
    )
  ) {
    return res.status(401).json({
      success: false,
      error: "Admin authorization failed."
    });
  }

  next();
}

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "SkyNexa Air",
    flightSystem: "SkyNexa managed listings",
    message: "Flight listing server is running"
  });
});

// --------------------------------------------------
// CURRENCY API
// --------------------------------------------------

let cachedRates = null;
let ratesUpdatedAt = 0;

async function getExchangeRates() {
  const now = Date.now();

  if (cachedRates && now - ratesUpdatedAt < 60 * 60 * 1000) {
    return cachedRates;
  }

  const response = await fetch(RATE_API);

  if (!response.ok) {
    throw new Error("Exchange rate service unavailable.");
  }

  const data = await response.json();

  if (data.result !== "success" || !data.rates) {
    throw new Error("Could not retrieve exchange rates.");
  }

  cachedRates = data.rates;
  ratesUpdatedAt = now;

  return cachedRates;
}

app.get("/api/currency/location", (req, res) => {
  const country = getCountryCode(req);
  const currency = CURRENCIES[country] || "USD";

  res.json({
    success: true,
    country,
    currency,
    symbol: CURRENCY_SYMBOLS[currency] || "$"
  });
});

app.get("/api/currency/supported", (req, res) => {
  res.json({
    success: true,
    currencies: [...new Set(Object.values(CURRENCIES))]
  });
});

app.get("/api/currency/convert", async (req, res) => {
  try {
    const amount = Number(req.query.amount || 1);
    const currency = String(
      req.query.currency || getCustomerCurrency(req)
    ).toUpperCase();

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Invalid amount." });
    }

    const rates = await getExchangeRates();
    const rate = rates[currency];

    if (!rate) {
      return res.status(400).json({
        error: "Currency is not supported."
      });
    }

    const converted = amount * rate;

    res.json({
      success: true,
      originalAmount: amount,
      originalCurrency: "USD",
      convertedAmount: Number(converted.toFixed(2)),
      currency,
      symbol: CURRENCY_SYMBOLS[currency] || currency,
      exchangeRate: rate,
      formattedAmount: formatMoney(converted, currency),
      rateTimestamp: new Date(ratesUpdatedAt).toISOString()
    });
  } catch (error) {
    console.error("Currency conversion error:", error);

    res.status(503).json({
      error: "Currency conversion is temporarily unavailable."
    });
  }
});

// --------------------------------------------------
// PUBLIC FLIGHT LISTINGS
// These are SkyNexa-managed listings, not verified
// live airline inventory.
// --------------------------------------------------

app.get("/api/flights", (req, res) => {
  const data = readData();

  const flights = data.flights.filter(
    flight => flight.status === "published"
  );

  res.json({
    success: true,
    source: "SkyNexa-managed listings",
    verifiedAirlineInventory: false,
    flights
  });
});

app.get("/api/flights/listings", (req, res) => {
  const data = readData();

  res.json({
    success: true,
    source: "SkyNexa-managed listings",
    verifiedAirlineInventory: false,
    flights: data.flights.filter(
      flight => flight.status === "published"
    )
  });
});

// --------------------------------------------------
// CUSTOMER BOOKING REQUESTS
// A request is not a confirmed airline reservation.
// --------------------------------------------------

app.post("/api/bookings", (req, res) => {
  try {
    const {
      flightId,
      name,
      email,
      phone,
      passengers = 1,
      notes = ""
    } = req.body;

    if (!flightId || !name || !email || !phone) {
      return res.status(400).json({
        success: false,
        error: "Flight, name, email and phone are required."
      });
    }

    const count = Number(passengers);

    if (!Number.isInteger(count) || count < 1 || count > 9) {
      return res.status(400).json({
        success: false,
        error: "Passenger count must be between 1 and 9."
      });
    }

    const data = readData();

    const flight = data.flights.find(
      item =>
        item.id === String(flightId) &&
        item.status === "published"
    );

    if (!flight) {
      return res.status(404).json({
        success: false,
        error: "This flight listing is unavailable."
      });
    }

    const booking = {
      id: crypto.randomUUID(),
      reference: "SNX-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
      flightId: flight.id,
      flight,
      customer: {
        name: String(name).trim(),
        email: String(email).trim(),
        phone: String(phone).trim()
      },
      passengers: count,
      notes: String(notes).trim(),
      status: "pending",
      paymentStatus: "not_paid",
      createdAt: new Date().toISOString()
    };

    data.bookings.unshift(booking);
    writeData(data);

    res.status(201).json({
      success: true,
      message: "Your booking request has been received. It is not yet a confirmed ticket.",
      booking: {
        reference: booking.reference,
        status: booking.status
      }
    });
  } catch (error) {
    console.error("Booking request error:", error);

    res.status(500).json({
      success: false,
      error: "Unable to submit booking request."
    });
  }
});

// --------------------------------------------------
// ADMIN: FLIGHT MANAGEMENT
// --------------------------------------------------

app.get("/api/admin/flights", requireAdmin, (req, res) => {
  const data = readData();

  res.json({
    success: true,
    flights: data.flights
  });
});

app.post("/api/admin/flights", requireAdmin, (req, res) => {
  try {
    const {
      airline,
      flightNumber,
      origin,
      destination,
      departureDate,
      departureTime,
      arrivalTime,
      price,
      currency = "USD",
      status = "published"
    } = req.body;

    if (
      !airline ||
      !flightNumber ||
      !origin ||
      !destination ||
      !departureDate ||
      price === undefined
    ) {
      return res.status(400).json({
        success: false,
        error: "Complete all required flight details."
      });
    }

    const amount = Number(price);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid flight price."
      });
    }

    const allowedStatuses = ["published", "draft", "cancelled"];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: "Invalid flight status."
      });
    }

    const data = readData();

    const flight = {
      id: crypto.randomUUID(),
      airline: String(airline).trim(),
      flightNumber: String(flightNumber).trim(),
      origin: String(origin).trim().toUpperCase(),
      destination: String(destination).trim().toUpperCase(),
      departureDate: String(departureDate),
      departureTime: String(departureTime || ""),
      arrivalTime: String(arrivalTime || ""),
      price: Number(amount.toFixed(2)),
      currency: String(currency).toUpperCase(),
      status,
      source: "SkyNexa-managed listing",
      verifiedAirlineInventory: false,
      createdAt: new Date().toISOString()
    };

    data.flights.unshift(flight);
    writeData(data);

    res.status(201).json({
      success: true,
      message: "Flight listing created.",
      flight
    });
  } catch (error) {
    console.error("Create flight error:", error);

    res.status(500).json({
      success: false,
      error: "Unable to create flight listing."
    });
  }
});

app.put("/api/admin/flights/:id", requireAdmin, (req, res) => {
  try {
    const data = readData();

    const index = data.flights.findIndex(
      flight => flight.id === req.params.id
    );

    if (index === -1) {
      return res.status(404).json({
        success: false,
        error: "Flight listing not found."
      });
    }

    const updates = req.body;

    const allowedFields = [
      "airline",
      "flightNumber",
      "origin",
      "destination",
      "departureDate",
      "departureTime",
      "arrivalTime",
      "price",
      "currency",
      "status"
    ];

    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        data.flights[index][field] = updates[field];
      }
    }

    if (updates.price !== undefined) {
      const price = Number(updates.price);

      if (!Number.isFinite(price) || price <= 0) {
        return res.status(400).json({
          success: false,
          error: "Enter a valid flight price."
        });
      }

      data.flights[index].price = Number(price.toFixed(2));
    }

    if (
      updates.status !== undefined &&
      !["published", "draft", "cancelled"].includes(updates.status)
    ) {
      return res.status(400).json({
        success: false,
        error: "Invalid flight status."
      });
    }

    if (updates.origin !== undefined) {
      data.flights[index].origin = String(updates.origin).toUpperCase();
    }

    if (updates.destination !== undefined) {
      data.flights[index].destination = String(updates.destination).toUpperCase();
    }

    writeData(data);

    res.json({
      success: true,
      message: "Flight listing updated.",
      flight: data.flights[index]
    });
  } catch (error) {
    console.error("Update flight error:", error);

    res.status(500).json({
      success: false,
      error: "Unable to update flight listing."
    });
  }
});

app.delete("/api/admin/flights/:id", requireAdmin, (req, res) => {
  const data = readData();

  const originalLength = data.flights.length;

  data.flights = data.flights.filter(
    flight => flight.id !== req.params.id
  );

  if (data.flights.length === originalLength) {
    return res.status(404).json({
      success: false,
      error: "Flight listing not found."
    });
  }

  writeData(data);

  res.json({
    success: true,
    message: "Flight listing deleted."
  });
});

// --------------------------------------------------
// ADMIN: CUSTOMER BOOKING REQUESTS
// --------------------------------------------------

app.get("/api/admin/bookings", requireAdmin, (req, res) => {
  const data = readData();

  res.json({
    success: true,
    bookings: data.bookings
  });
});

app.patch("/api/admin/bookings/:id/status", requireAdmin, (req, res) => {
  const allowedStatuses = [
    "pending",
    "under_review",
    "approved",
    "rejected",
    "cancelled"
  ];

  const status = String(req.body.status || "");

  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({
      success: false,
      error: "Invalid booking status."
    });
  }

  const data = readData();

  const booking = data.bookings.find(
    item => item.id === req.params.id
  );

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking request not found."
    });
  }

  booking.status = status;
  booking.updatedAt = new Date().toISOString();

  writeData(data);

  res.json({
    success: true,
    message: "Booking request status updated.",
    booking
  });
});

// --------------------------------------------------
// OPTIONAL DUFFEL LIVE FLIGHT SEARCH
// Requires DUFFEL_ACCESS_TOKEN in Render.
// --------------------------------------------------

app.post("/api/flights/search", async (req, res) => {
  try {
    if (!DUFFEL_ACCESS_TOKEN) {
      return res.status(503).json({
        error: "Live flight search is not enabled.",
        message: "A Duffel API access token is required."
      });
    }

    const {
      origin,
      destination,
      departureDate,
      returnDate,
      passengers = 1,
      cabin = "economy"
    } = req.body;

    if (!origin || !destination || !departureDate) {
      return res.status(400).json({
        error: "Enter origin, destination and departure date."
      });
    }

    const count = Number(passengers);

    if (!Number.isInteger(count) || count < 1 || count > 9) {
      return res.status(400).json({
        error: "Passenger count must be between 1 and 9."
      });
    }

    const slices = [{
      origin: String(origin).toUpperCase(),
      destination: String(destination).toUpperCase(),
      departure_date: departureDate
    }];

    if (returnDate) {
      slices.push({
        origin: String(destination).toUpperCase(),
        destination: String(origin).toUpperCase(),
        departure_date: returnDate
      });
    }

    const passengersList = Array.from(
      { length: count },
      () => ({ type: "adult" })
    );

    const response = await fetch(
      "https://api.duffel.com/air/offer_requests",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${DUFFEL_ACCESS_TOKEN}`,
          "Duffel-Version": "v2",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          data: {
            slices,
            passengers: passengersList,
            cabin_class: cabin,
            return_offers: true
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      return res.status(400).json({
        error: "Flight provider search failed.",
        details: result
      });
    }

    const offers = result.data?.offers || [];
    const rates = await getExchangeRates();
    const customerCurrency = getCustomerCurrency(req);
    const exchangeRate = rates[customerCurrency];

    const formattedOffers = offers.map(offer => {
      const originalTotal = Number(offer.total_amount);
      const originalCurrency = offer.total_currency;

      if (!Number.isFinite(originalTotal) || !rates[originalCurrency]) {
        return {
          ...offer,
          currencyConversionAvailable: false
        };
      }

      // Convert supplier total to USD first.
      let totalUSD = originalTotal / rates[originalCurrency];

      // Apply the user-defined minimum to Houston-Israel fares.
      if (isHoustonToIsrael(origin, destination)) {
        const minimumFare = MIN_HOUSTON_ISRAEL_FARE_USD * count;
        totalUSD = Math.max(totalUSD, minimumFare);
      }

      if (!exchangeRate) {
        return {
          ...offer,
          currencyConversionAvailable: false
        };
      }

      const localTotal = totalUSD * exchangeRate;

      return {
        ...offer,
        displayCurrency: customerCurrency,
        displayTotal: Number(localTotal.toFixed(2)),
        displayFormatted: formatMoney(localTotal, customerCurrency),
        originalSupplierCurrency: originalCurrency,
        originalSupplierTotal: originalTotal,
        minimumApplied:
          isHoustonToIsrael(origin, destination) &&
          totalUSD >= MIN_HOUSTON_ISRAEL_FARE_USD * count
      };
    });

    res.json({
      success: true,
      detectedCountry: getCountryCode(req),
      displayCurrency: customerCurrency,
      offers: formattedOffers
    });
  } catch (error) {
    console.error("Flight search error:", error);

    res.status(500).json({
      error: "Unable to search flights."
    });
  }
});

// --------------------------------------------------
// PAYMENTS
// Disabled until real airline ticket fulfilment
// and booking confirmation are connected.
// --------------------------------------------------

app.post("/api/payments/initialize", (req, res) => {
  res.status(409).json({
    success: false,
    error: "Flight payments are temporarily unavailable.",
    message: "A confirmed airline booking and ticketing process must be connected before payment can be accepted."
  });
});

app.get("/api/payments/verify/:reference", (req, res) => {
  res.status(409).json({
    success: false,
    error: "Payment verification is unavailable because flight payments are disabled."
  });
});

// --------------------------------------------------
// WEBSITE FILES AND FALLBACK
// --------------------------------------------------

app.use(express.static(path.join(__dirname, "public")));

app.get("*", (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log(`SkyNexa Air running on port ${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
});
