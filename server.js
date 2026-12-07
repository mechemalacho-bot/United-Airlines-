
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
  return String(origin).toUpperCase() === "IAH" &&
    ISRAEL_AIRPORTS.includes(String(destination).toUpperCase());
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
  return CURRENCIES[getCountryCode(req)] || "USD";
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
      bookings: Array.isArray(data.bookings)
        ? data.bookings.map(booking => ({
            ...booking,
            paymentStatus: booking.paymentStatus || "not_requested",
            paymentDetails: booking.paymentDetails || null,
            paymentProof: booking.paymentProof || null
          }))
        : []
    };
  } catch (error) {
    console.error("Data file read error:", error);
    return { flights: [], bookings: [] };
  }
}

function writeData(data) {
  ensureDataFile();

  const temporaryFile = DATA_FILE + ".tmp";

  fs.writeFileSync(temporaryFile, JSON.stringify(data, null, 2));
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

function clean(value, maxLength = 300) {
  return String(value || "").trim().slice(0, maxLength);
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

  if (cachedRates && now - ratesUpdatedAt < 3600000) {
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
      return res.status(400).json({ error: "Currency is not supported." });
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
// --------------------------------------------------

app.get("/api/flights", (req, res) => {
  const data = readData();

  res.json({
    success: true,
    source: "SkyNexa-managed listings",
    verifiedAirlineInventory: false,
    flights: data.flights.filter(flight => flight.status === "published")
  });
});

app.get("/api/flights/listings", (req, res) => {
  const data = readData();

  res.json({
    success: true,
    source: "SkyNexa-managed listings",
    verifiedAirlineInventory: false,
    flights: data.flights.filter(flight => flight.status === "published")
  });
});

// --------------------------------------------------
// CUSTOMER BOOKING REQUESTS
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
        error: "Select a flight and provide your name, email and phone."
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

    const flight = data.flights.find(item =>
      item.id === String(flightId) && item.status === "published"
    );

    if (!flight) {
      return res.status(404).json({
        success: false,
        error: "This flight listing is unavailable. Please select a published SkyNexa listing."
      });
    }

    const price = Number(flight.price);

    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({
        success: false,
        error: "This listing does not have a valid price."
      });
    }

    const booking = {
      id: crypto.randomUUID(),
      reference: "SNX-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
      flightId: flight.id,
      flight,
      customer: {
        name: clean(name, 120),
        email: clean(email, 180).toLowerCase(),
        phone: clean(phone, 50)
      },
      passengers: count,
      notes: clean(notes, 1500),
      totalAmount: Number((price * count).toFixed(2)),
      currency: String(flight.currency || "USD").toUpperCase(),
      status: "pending",
      paymentStatus: "not_requested",
      paymentDetails: null,
      paymentProof: null,
      createdAt: new Date().toISOString()
    };

    data.bookings.unshift(booking);
    writeData(data);

    res.status(201).json({
      success: true,
      message: "Your booking request has been received. It is not yet a confirmed ticket.",
      booking: {
        id: booking.id,
        reference: booking.reference,
        status: booking.status,
        paymentStatus: booking.paymentStatus,
        totalAmount: booking.totalAmount,
        currency: booking.currency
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
// CUSTOMER: REQUEST PAYMENT DETAILS
// --------------------------------------------------

app.post("/api/bookings/:reference/payment-request", (req, res) => {
  const email = clean(req.body.email, 180).toLowerCase();

  if (!email) {
    return res.status(400).json({
      success: false,
      error: "Enter the email address used for the booking."
    });
  }

  const data = readData();

  const booking = data.bookings.find(item =>
    item.reference === req.params.reference &&
    item.customer.email === email
  );

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking reference or email was not found."
    });
  }

  if (booking.paymentStatus === "paid") {
    return res.status(409).json({
      success: false,
      error: "This booking is already marked as paid."
    });
  }

  if (booking.paymentStatus === "rejected") {
    return res.status(409).json({
      success: false,
      error: "This payment request was rejected. Contact SkyNexa Air."
    });
  }

  booking.paymentStatus = booking.paymentDetails
    ? "details_sent"
    : "details_requested";

  booking.paymentRequestedAt = new Date().toISOString();

  writeData(data);

  res.json({
    success: true,
    message: booking.paymentDetails
      ? "Payment details are available."
      : "Your request for payment details has been sent. Please wait for our team.",
    paymentStatus: booking.paymentStatus,
    paymentDetails: booking.paymentDetails
  });
});

// --------------------------------------------------
// CUSTOMER: CHECK BOOKING AND PAYMENT STATUS
// --------------------------------------------------

app.get("/api/bookings/:reference", (req, res) => {
  const email = clean(req.query.email, 180).toLowerCase();

  if (!email) {
    return res.status(400).json({
      success: false,
      error: "Email address is required."
    });
  }

  const data = readData();

  const booking = data.bookings.find(item =>
    item.reference === req.params.reference &&
    item.customer.email === email
  );

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking reference or email was not found."
    });
  }

  res.json({
    success: true,
    booking: {
      reference: booking.reference,
      customer: booking.customer,
      flight: booking.flight,
      passengers: booking.passengers,
      totalAmount: booking.totalAmount,
      currency: booking.currency,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
      paymentDetails: booking.paymentDetails,
      paymentProof: booking.paymentProof
        ? {
            submittedAt: booking.paymentProof.submittedAt,
            transferReference: booking.paymentProof.transferReference,
            payerName: booking.paymentProof.payerName
          }
        : null
    }
  });
});

// --------------------------------------------------
// CUSTOMER: SUBMIT TRANSFER EVIDENCE
// --------------------------------------------------

app.post("/api/bookings/:reference/payment-proof", (req, res) => {
  const email = clean(req.body.email, 180).toLowerCase();
  const payerName = clean(req.body.payerName, 120);
  const transferReference = clean(req.body.transferReference, 150);

  if (!email || !payerName || !transferReference) {
    return res.status(400).json({
      success: false,
      error: "Email, payer name and transfer reference are required."
    });
  }

  const data = readData();

  const booking = data.bookings.find(item =>
    item.reference === req.params.reference &&
    item.customer.email === email
  );

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking reference or email was not found."
    });
  }

  if (!booking.paymentDetails) {
    return res.status(409).json({
      success: false,
      error: "Payment details have not yet been sent by our team."
    });
  }

  if (booking.paymentStatus === "paid") {
    return res.status(409).json({
      success: false,
      error: "This payment is already confirmed."
    });
  }

  booking.paymentProof = {
    payerName,
    transferReference,
    submittedAt: new Date().toISOString()
  };

  booking.paymentStatus = "proof_submitted";
  writeData(data);

  res.json({
    success: true,
    message: "Payment evidence received. Your transfer is awaiting manual verification. Do not treat this as payment confirmation."
  });
});

// --------------------------------------------------
// ADMIN: FLIGHT MANAGEMENT
// --------------------------------------------------

app.get("/api/admin/flights", requireAdmin, (req, res) => {
  res.json({ success: true, flights: readData().flights });
});

app.post("/api/admin/flights", requireAdmin, (req, res) => {
  try {
    const {
      airline, flightNumber, origin, destination,
      departureDate, departureTime, arrivalTime,
      price, currency = "USD", status = "published"
    } = req.body;

    if (!airline || !flightNumber || !origin || !destination ||
        !departureDate || price === undefined) {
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

    if (!["published", "draft", "cancelled"].includes(status)) {
      return res.status(400).json({
        success: false,
        error: "Invalid flight status."
      });
    }

    const data = readData();

    const flight = {
      id: crypto.randomUUID(),
      airline: clean(airline, 120),
      flightNumber: clean(flightNumber, 60),
      origin: clean(origin, 10).toUpperCase(),
      destination: clean(destination, 10).toUpperCase(),
      departureDate: clean(departureDate, 30),
      departureTime: clean(departureTime, 30),
      arrivalTime: clean(arrivalTime, 30),
      price: Number(amount.toFixed(2)),
      currency: clean(currency, 5).toUpperCase(),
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
  const data = readData();
  const index = data.flights.findIndex(f => f.id === req.params.id);

  if (index === -1) {
    return res.status(404).json({
      success: false,
      error: "Flight listing not found."
    });
  }

  const allowed = [
    "airline", "flightNumber", "origin", "destination",
    "departureDate", "departureTime", "arrivalTime",
    "price", "currency", "status"
  ];

  for (const field of allowed) {
    if (req.body[field] !== undefined) {
      data.flights[index][field] = req.body[field];
    }
  }

  if (req.body.price !== undefined) {
    const price = Number(req.body.price);
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid flight price."
      });
    }
    data.flights[index].price = Number(price.toFixed(2));
  }

  if (req.body.status !== undefined &&
      !["published", "draft", "cancelled"].includes(req.body.status)) {
    return res.status(400).json({
      success: false,
      error: "Invalid flight status."
    });
  }

  if (req.body.origin !== undefined) {
    data.flights[index].origin = clean(req.body.origin, 10).toUpperCase();
  }

  if (req.body.destination !== undefined) {
    data.flights[index].destination = clean(req.body.destination, 10).toUpperCase();
  }

  writeData(data);

  res.json({
    success: true,
    message: "Flight listing updated.",
    flight: data.flights[index]
  });
});

app.delete("/api/admin/flights/:id", requireAdmin, (req, res) => {
  const data = readData();
  const originalLength = data.flights.length;

  data.flights = data.flights.filter(f => f.id !== req.params.id);

  if (data.flights.length === originalLength) {
    return res.status(404).json({
      success: false,
      error: "Flight listing not found."
    });
  }

  writeData(data);
  res.json({ success: true, message: "Flight listing deleted." });
});

// --------------------------------------------------
// ADMIN: VIEW BOOKINGS
// --------------------------------------------------

app.get("/api/admin/bookings", requireAdmin, (req, res) => {
  res.json({
    success: true,
    bookings: readData().bookings
  });
});

// --------------------------------------------------
// ADMIN: SEND PAYMENT DETAILS
// --------------------------------------------------

app.post("/api/admin/bookings/:id/payment-details", requireAdmin, (req, res) => {
  const bankName = clean(req.body.bankName, 100);
  const accountName = clean(req.body.accountName, 120);
  const accountNumber = clean(req.body.accountNumber, 40);
  const instructions = clean(req.body.instructions, 500);

  if (!bankName || !accountName || !accountNumber) {
    return res.status(400).json({
      success: false,
      error: "Bank name, account name and account number are required."
    });
  }

  const data = readData();
  const booking = data.bookings.find(item => item.id === req.params.id);

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking request not found."
    });
  }

  if (booking.paymentStatus === "paid") {
    return res.status(409).json({
      success: false,
      error: "This booking is already marked as paid."
    });
  }

  booking.paymentDetails = {
    bankName,
    accountName,
    accountNumber,
    instructions,
    amount: booking.totalAmount,
    currency: booking.currency,
    sentAt: new Date().toISOString()
  };

  booking.paymentStatus = "details_sent";
  writeData(data);

  res.json({
    success: true,
    message: "Payment details saved and made available to the customer."
  });
});

// --------------------------------------------------
// ADMIN: VERIFY PAYMENT
// --------------------------------------------------

app.patch("/api/admin/bookings/:id/payment-status", requireAdmin, (req, res) => {
  const status = String(req.body.status || "");

  if (!["paid", "rejected"].includes(status)) {
    return res.status(400).json({
      success: false,
      error: "Payment status must be paid or rejected."
    });
  }

  const data = readData();
  const booking = data.bookings.find(item => item.id === req.params.id);

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking request not found."
    });
  }

  if (status === "paid" && !booking.paymentProof) {
    return res.status(409).json({
      success: false,
      error: "The customer must submit a transfer reference before payment can be confirmed."
    });
  }

  booking.paymentStatus = status;
  booking.paymentVerifiedAt = new Date().toISOString();
  booking.paymentVerifiedByAdmin = true;

  writeData(data);

  res.json({
    success: true,
    message: status === "paid"
      ? "Payment marked as paid. This does not itself issue an airline ticket."
      : "Payment marked as rejected."
  });
});

// --------------------------------------------------
// ADMIN: BOOKING STATUS
// --------------------------------------------------

app.patch("/api/admin/bookings/:id/status", requireAdmin, (req, res) => {
  const allowedStatuses = [
    "pending", "under_review", "approved", "rejected", "cancelled"
  ];

  const status = String(req.body.status || "");

  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({
      success: false,
      error: "Invalid booking status."
    });
  }

  const data = readData();
  const booking = data.bookings.find(item => item.id === req.params.id);

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking request not found."
    });
  }

  if (status === "approved" && booking.paymentStatus !== "paid") {
    return res.status(409).json({
      success: false,
      error: "Verify payment before approving this booking."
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
      origin, destination, departureDate, returnDate,
      passengers = 1, cabin = "economy"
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
            passengers: Array.from({ length: count }, () => ({ type: "adult" })),
            cabin_class: String(cabin).toLowerCase().replace(" ", "_"),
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

    res.json({
      success: true,
      detectedCountry: getCountryCode(req),
      displayCurrency: getCustomerCurrency(req),
      offers: result.data?.offers || [],
      message: "These are supplier offers for review. They are not SkyNexa booking confirmations."
    });
  } catch (error) {
    console.error("Flight search error:", error);
    res.status(500).json({ error: "Unable to search flights." });
  }
});

// --------------------------------------------------
// OLD PAYMENT INITIALIZATION: NOT USED
// --------------------------------------------------

app.post("/api/payments/initialize", (req, res) => {
  res.status(409).json({
    success: false,
    error: "Automated card payments are not enabled. Use the manual payment request process."
  });
});

app.get("/api/payments/verify/:reference", (req, res) => {
  res.status(409).json({
    success: false,
    error: "Automated payment verification is not enabled."
  });
});

// --------------------------------------------------
// WEBSITE FILES
// --------------------------------------------------

app.use(express.static(path.join(__dirname, "public")));

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log(`SkyNexa Air running on port ${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
});
