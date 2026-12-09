
require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 10000;

const ADMIN_API_KEY = process.env.ADMIN_API_KEY || "";
const DUFFEL_ACCESS_TOKEN = process.env.DUFFEL_ACCESS_TOKEN || "";
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const RESEND_FROM_EMAIL =
  process.env.RESEND_FROM_EMAIL || "SkyNexa Air <onboarding@resend.dev>";
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");

const PAYSTACK_API = "https://api.paystack.co";
const RATE_API = "https://open.er-api.com/v6/latest/USD";

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "skynexa-data.json");
const RECEIPTS_DIR = path.join(DATA_DIR, "payment-receipts");

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

const CABIN_PRICES = Object.freeze({
  economy: 2800.50,
  premium_economy: 3270.63,
  business: 4640.98,
  first_class: 5790.64
});

const CABIN_NAMES = Object.freeze({
  economy: "Economy",
  premium_economy: "Economy Premium",
  business: "Business",
  first_class: "First Class"
});

const BOOKING_STATUSES = [
  "pending",
  "reviewing",
  "awaiting_payment",
  "awaiting_flight_booking",
  "confirmed",
  "ticketed",
  "cancelled",
  "rejected"
];

const CURRENCIES = {
  US: "USD", NG: "NGN", GB: "GBP", IL: "ILS", CA: "CAD",
  AU: "AUD", EU: "EUR", FR: "EUR", DE: "EUR", IT: "EUR",
  ES: "EUR", NL: "EUR", IE: "EUR", GH: "GHS", ZA: "ZAR",
  KE: "KES", UG: "UGX", IN: "INR", AE: "AED", SA: "SAR",
  CH: "CHF", JP: "JPY", CN: "CNY", BR: "BRL", MX: "MXN",
  SG: "SGD", NZ: "NZD", TR: "TRY"
};

const CURRENCY_SYMBOLS = {
  USD: "$", NGN: "₦", GBP: "£", EUR: "€", ILS: "₪",
  CAD: "CA$", AUD: "A$", GHS: "GH₵", ZAR: "R",
  KES: "KSh", UGX: "USh", INR: "₹", AED: "د.إ",
  SAR: "﷼", CHF: "CHF", JPY: "¥", CNY: "¥",
  BRL: "R$", MXN: "MX$", SGD: "S$", NZD: "NZ$", TRY: "₺"
};

app.set("trust proxy", 1);
app.disable("x-powered-by");

/* --------------------------------------------------
   GENERAL HELPERS
-------------------------------------------------- */

function clean(value, max = 300) {
  return String(value ?? "").trim().slice(0, max);
}

function normalizeCabin(value) {
  const cabin = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  return Object.prototype.hasOwnProperty.call(CABIN_PRICES, cabin)
    ? cabin
    : null;
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));
}

function formatMoney(amount, currency = "NGN") {
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency
  }).format(Number(amount) || 0);
}

function getCountryCode(req) {
  return String(
    req.headers["cf-ipcountry"] ||
    req.headers["x-vercel-ip-country"] ||
    req.headers["x-country-code"] ||
    "NG"
  ).toUpperCase();
}

function getCustomerCurrency(req) {
  return CURRENCIES[getCountryCode(req)] || "USD";
}

function makeReference() {
  return "SNX-" + crypto.randomBytes(5).toString("hex").toUpperCase();
}

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

/* --------------------------------------------------
   DATA STORAGE
-------------------------------------------------- */

function ensureStorage() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });

  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(
      DATA_FILE,
      JSON.stringify({ bookings: [], flights: [] }, null, 2)
    );
  }
}

function readData() {
  ensureStorage();

  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));

    return {
      bookings: Array.isArray(data.bookings) ? data.bookings : [],
      flights: Array.isArray(data.flights) ? data.flights : []
    };
  } catch (error) {
    console.error("Data file read error:", error);
    throw new Error("Booking data could not be read.");
  }
}

function writeData(data) {
  ensureStorage();

  const temporary = DATA_FILE + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2));
  fs.renameSync(temporary, DATA_FILE);
}

ensureStorage();

/* --------------------------------------------------
   ADMIN AUTHENTICATION
-------------------------------------------------- */

function requireAdmin(req, res, next) {
  if (!ADMIN_API_KEY) {
    return res.status(503).json({
      success: false,
      error: "Admin access is not configured."
    });
  }

  const supplied = req.headers["x-admin-key"];

  if (
    typeof supplied !== "string" ||
    supplied.length !== ADMIN_API_KEY.length ||
    !crypto.timingSafeEqual(
      Buffer.from(supplied),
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

function findBookingByReference(reference) {
  const data = readData();

  const booking = data.bookings.find(item =>
    String(item.reference).toUpperCase() ===
    String(reference).toUpperCase()
  );

  return { data, booking };
}

function findCustomerBooking(reference, email) {
  const result = findBookingByReference(reference);

  if (!result.booking) return result;

  if (
    String(result.booking.customer?.email || "").toLowerCase() !==
    String(email || "").toLowerCase()
  ) {
    return { data: result.data, booking: null };
  }

  return result;
}

/* --------------------------------------------------
   CURRENCY CONVERSION
-------------------------------------------------- */

let cachedRates = null;
let ratesUpdatedAt = 0;

async function getExchangeRates() {
  if (cachedRates && Date.now() - ratesUpdatedAt < 300000) {
    return cachedRates;
  }

  const response = await fetch(RATE_API);

  if (!response.ok) {
    throw new Error("Exchange-rate service is unavailable.");
  }

  const result = await response.json();

  if (result.result !== "success" || !result.rates) {
    throw new Error("Exchange-rate information is unavailable.");
  }

  cachedRates = result.rates;
  ratesUpdatedAt = Date.now();

  return cachedRates;
}

async function convertUsdToNgn(amount) {
  const rates = await getExchangeRates();
  const rate = Number(rates.NGN);

  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error("A valid USD to NGN exchange rate is unavailable.");
  }

  return {
    rate,
    amount: Math.round(Number(amount) * rate * 100) / 100
  };
}

app.get("/api/currency/location", (req, res) => {
  const country = getCountryCode(req);
  const currency = CURRENCIES[country] || "USD";

  res.json({
    success: true,
    country,
    currency,
    symbol: CURRENCY_SYMBOLS[currency] || currency
  });
});

app.get("/api/currency/supported", (req, res) => {
  res.json({
    success: true,
    currencies: [...new Set(Object.values(CURRENCIES))]
  });
});

app.get("/api/currency/convert", asyncRoute(async (req, res) => {
  const amount = Number(req.query.amount || 0);
  const currency = String(
    req.query.currency || getCustomerCurrency(req)
  ).toUpperCase();

  if (!Number.isFinite(amount) || amount < 0) {
    return res.status(400).json({ error: "Invalid amount." });
  }

  const rates = await getExchangeRates();

  if (!rates[currency]) {
    return res.status(400).json({ error: "Unsupported currency." });
  }

  const converted = Math.round(amount * rates[currency] * 100) / 100;

  res.json({
    success: true,
    originalAmount: amount,
    originalCurrency: "USD",
    convertedAmount: converted,
    currency,
    symbol: CURRENCY_SYMBOLS[currency] || currency,
    exchangeRate: rates[currency],
    formattedAmount: formatMoney(converted, currency),
    rateTimestamp: new Date(ratesUpdatedAt).toISOString()
  });
}));

/* --------------------------------------------------
   PUBLIC PRICING
-------------------------------------------------- */

app.get("/api/pricing", (req, res) => {
  res.json({
    success: true,
    currency: "USD",
    pricingBasis: "per_passenger",
    prices: CABIN_PRICES,
    cabinNames: CABIN_NAMES,
    message: "Final checkout is calculated and verified by the server."
  });
});

/* --------------------------------------------------
   EMAIL SERVICE
-------------------------------------------------- */

async function sendEmail({ to, subject, html }) {
  if (!RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is not configured.");
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: RESEND_FROM_EMAIL,
      to: [to],
      subject,
      html
    })
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(clean(result.message || "Email could not be sent.", 300));
  }

  return result;
}

/* --------------------------------------------------
   RECEIPT UPLOADS
-------------------------------------------------- */

function decodeReceipt(dataUrl) {
  if (typeof dataUrl !== "string") {
    throw new Error("Select a receipt image.");
  }

  const match = dataUrl.match(
    /^data:(image\/jpeg|image\/png|image\/webp);base64,([A-Za-z0-9+/=]+)$/
  );

  if (!match) {
    throw new Error("Receipt must be a JPG, PNG or WebP image.");
  }

  const mimeType = match[1];
  const base64 = match[2];
  const buffer = Buffer.from(base64, "base64");

  if (!buffer.length || buffer.length > MAX_RECEIPT_BYTES) {
    throw new Error("Receipt image must not exceed 5 MB.");
  }

  if (
    buffer.toString("base64").replace(/=+$/, "") !==
    base64.replace(/=+$/, "")
  ) {
    throw new Error("Invalid receipt image.");
  }

  let valid = false;

  if (mimeType === "image/jpeg") {
    valid = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }

  if (mimeType === "image/png") {
    valid = buffer.subarray(0, 8).equals(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    );
  }

  if (mimeType === "image/webp") {
    valid =
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP";
  }

  if (!valid) throw new Error("Receipt image format is invalid.");

  return { buffer, mimeType };
}

function saveReceipt(dataUrl, bookingId) {
  const { buffer, mimeType } = decodeReceipt(dataUrl);

  const extension = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp"
  }[mimeType];

  const filename = `${bookingId}-${crypto.randomUUID()}${extension}`;

  fs.writeFileSync(
    path.join(RECEIPTS_DIR, filename),
    buffer,
    { flag: "wx" }
  );

  return {
    filename,
    mimeType,
    size: buffer.length,
    submittedAt: new Date().toISOString()
  };
}

/* --------------------------------------------------
   PAYSTACK API
-------------------------------------------------- */

async function paystackRequest(endpoint, options = {}) {
  if (!PAYSTACK_SECRET_KEY) {
    throw new Error("PAYSTACK_SECRET_KEY is not configured.");
  }

  const response = await fetch(`${PAYSTACK_API}${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok || result.status !== true) {
    throw new Error(clean(result.message || "Paystack request failed.", 300));
  }

  return result.data;
}

async function verifyAndRecordPaystackPayment(reference) {
  const transaction = await paystackRequest(
    `/transaction/verify/${encodeURIComponent(reference)}`
  );

  const data = readData();

  const booking = data.bookings.find(item =>
    item.payment?.paystackReference === reference
  );

  if (!booking) {
    throw new Error("No booking matches this payment reference.");
  }

  const expectedKobo = Number(booking.payment?.expectedKobo);

  if (
    transaction.status !== "success" ||
    transaction.currency !== "NGN" ||
    Number(transaction.amount) !== expectedKobo ||
    !Number.isSafeInteger(expectedKobo) ||
    expectedKobo <= 0
  ) {
    throw new Error("Paystack payment could not be verified against this booking.");
  }

  if (booking.paymentStatus !== "paid") {
    booking.paymentStatus = "paid";

    booking.payment = {
      ...booking.payment,
      status: "paid",
      verifiedAt: new Date().toISOString(),
      channel: transaction.channel || null,
      paidAt: transaction.paid_at || null,
      transactionId: transaction.id || null,
      currency: "NGN",
      amountNgn: expectedKobo / 100
    };

    if (
      !["ticketed", "confirmed", "cancelled", "rejected"].includes(
        booking.status
      )
    ) {
      booking.status = "awaiting_flight_booking";
    }

    booking.updatedAt = new Date().toISOString();
    writeData(data);
  }

  return booking;
}

/* --------------------------------------------------
   PAYSTACK WEBHOOK
-------------------------------------------------- */

app.post(
  "/api/paystack/webhook",
  express.raw({ type: "application/json", limit: "1mb" }),
  asyncRoute(async (req, res) => {
    if (!PAYSTACK_SECRET_KEY) return res.sendStatus(503);

    const signature = req.headers["x-paystack-signature"];

    if (typeof signature !== "string" || !Buffer.isBuffer(req.body)) {
      return res.sendStatus(400);
    }

    const expected = crypto
      .createHmac("sha512", PAYSTACK_SECRET_KEY)
      .update(req.body)
      .digest("hex");

    const suppliedBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);

    if (
      suppliedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)
    ) {
      return res.sendStatus(401);
    }

    let event;

    try {
      event = JSON.parse(req.body.toString("utf8"));
    } catch {
      return res.sendStatus(400);
    }

    if (event.event === "charge.success" && event.data?.reference) {
      await verifyAndRecordPaystackPayment(
        String(event.data.reference)
      );
    }

    res.sendStatus(200);
  })
);

/* --------------------------------------------------
   JSON MIDDLEWARE
-------------------------------------------------- */

app.use(express.json({ limit: "8mb" }));

/* --------------------------------------------------
   HOMEPAGE
-------------------------------------------------- */

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

/* --------------------------------------------------
   EMAIL TEST ROUTE
-------------------------------------------------- */

app.post(
  "/api/admin/test-email",
  requireAdmin,
  asyncRoute(async (req, res) => {
    const to = clean(
      req.body.email || req.body.to,
      180
    ).toLowerCase();

    if (!validEmail(to)) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid test email address."
      });
    }

    const result = await sendEmail({
      to,
      subject: "SkyNexa Air — Email Test",
      html: "<h1>SkyNexa Air</h1><p>Your email connection is working.</p>"
    });

    res.json({
      success: true,
      message: "Test email accepted by Resend.",
      emailId: result.id || null
    });
  })
);

/* --------------------------------------------------
   HEALTH CHECK
-------------------------------------------------- */

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "SkyNexa Air",
    pricing: "fixed_per_passenger",
    paymentProvider: PAYSTACK_SECRET_KEY ? "configured" : "not_configured",
    flightSearch: DUFFEL_ACCESS_TOKEN ? "configured" : "not_configured",
    email: RESEND_API_KEY ? "configured" : "not_configured"
  });
});

/* --------------------------------------------------
   CUSTOMER: CREATE BOOKING
-------------------------------------------------- */

app.post("/api/bookings", asyncRoute(async (req, res) => {
  const body = req.body || {};

  const name = clean(body.name || body.contactName, 120);
  const email = clean(body.email, 180).toLowerCase();
  const phone = clean(body.phone, 50);

  const passengers = Number(body.passengers || 1);
  const cabin = normalizeCabin(body.cabin || "economy");

  const origin = clean(body.origin, 10).toUpperCase();
  const destination = clean(body.destination, 10).toUpperCase();
  const departureDate = clean(body.departureDate, 20);
  const returnDate = clean(body.returnDate, 20);

  if (!name || !validEmail(email) || !phone) {
    return res.status(400).json({
      success: false,
      error: "Enter your full name, valid email address and phone number."
    });
  }

  if (!Number.isInteger(passengers) || passengers < 1 || passengers > 9) {
    return res.status(400).json({
      success: false,
      error: "Passenger count must be between 1 and 9."
    });
  }

  if (!cabin) {
    return res.status(400).json({
      success: false,
      error: "Select a valid cabin class."
    });
  }

  if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination)) {
    return res.status(400).json({
      success: false,
      error: "Enter valid three-letter airport codes."
    });
  }

  if (origin === destination) {
    return res.status(400).json({
      success: false,
      error: "Origin and destination cannot be the same."
    });
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(departureDate)) {
    return res.status(400).json({
      success: false,
      error: "Enter a valid departure date."
    });
  }

  if (
    body.tripType === "roundtrip" &&
    !/^\d{4}-\d{2}-\d{2}$/.test(returnDate)
  ) {
    return res.status(400).json({
      success: false,
      error: "Enter a valid return date."
    });
  }

  const pricePerPassenger = CABIN_PRICES[cabin];
  const totalUsd = Math.round(
    pricePerPassenger * passengers * 100
  ) / 100;

  const passengerNames = clean(
    body.passengerNames ||
    (Array.isArray(body.passengerDetails)
      ? body.passengerDetails.map(p => p.name).join(", ")
      : ""),
    1500
  );

  const booking = {
    id: crypto.randomUUID(),
    reference: makeReference(),

    customer: { name, email, phone },

    itinerary: {
      origin,
      destination,
      originCity: clean(body.originCity, 100),
      destinationCity: clean(body.destinationCity, 100),
      departureDate,
      returnDate,
      tripType: clean(
        body.tripType || (returnDate ? "roundtrip" : "oneway"),
        20
      ),
      cabin
    },

    passengers,
    passengerNames,

    passengerDetails: Array.isArray(body.passengerDetails)
      ? body.passengerDetails.slice(0, 9).map(person => ({
          name: clean(person.name, 120),
          dateOfBirth: clean(person.dateOfBirth, 20)
        }))
      : [],

    notes: clean(body.notes, 1500),

    fare: {
      confirmed: true,
      cabin,
      cabinName: CABIN_NAMES[cabin],
      currency: "USD",
      pricePerPassenger,
      passengers,
      totalUsd,
      pricingBasis: "per_passenger"
    },

    cabin,
    pricePerPassenger,
    totalAmount: totalUsd,
    currency: "USD",

    flight: {
      airline: "Awaiting flight booking",
      flightNumber: "To be confirmed",
      origin,
      destination,
      departureDate,
      departureTime: "",
      arrivalTime: ""
    },

    status: "awaiting_payment",
    paymentStatus: "unpaid",

    payment: {
      status: "unpaid",
      provider: "paystack",
      currency: "NGN"
    },

    paymentDetails: null,
    paymentProof: null,
    messages: [],

    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const data = readData();
  data.bookings.unshift(booking);
  writeData(data);

  res.status(201).json({
    success: true,
    message: "Your booking request has been received. Complete payment to proceed to flight booking.",
    booking: {
      id: booking.id,
      reference: booking.reference,
      customer: booking.customer,
      itinerary: booking.itinerary,
      passengers,
      cabin,
      fare: booking.fare,
      totalAmount: totalUsd,
      currency: "USD",
      status: booking.status,
      paymentStatus: booking.paymentStatus
    }
  });
}));

/* --------------------------------------------------
   CUSTOMER: LOOK UP BOOKING
-------------------------------------------------- */

app.get("/api/bookings/:reference", (req, res) => {
  const email = clean(req.query.email, 180).toLowerCase();

  if (!validEmail(email)) {
    return res.status(400).json({
      success: false,
      error: "Enter the email address used for the booking."
    });
  }

  const { booking } = findCustomerBooking(
    req.params.reference,
    email
  );

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking reference or email was not found."
    });
  }

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    booking: {
      ...booking,

      paymentProof: booking.paymentProof
        ? {
            submittedAt: booking.paymentProof.submittedAt,
            transferReference: booking.paymentProof.transferReference,
            payerName: booking.paymentProof.payerName,

            receipt: booking.paymentProof.receipt
              ? {
                  submittedAt: booking.paymentProof.receipt.submittedAt,
                  mimeType: booking.paymentProof.receipt.mimeType,
                  size: booking.paymentProof.receipt.size
                }
              : null
          }
        : null
    }
  });
});

/* --------------------------------------------------
   CUSTOMER: INITIALIZE PAYSTACK PAYMENT
-------------------------------------------------- */

app.post("/api/payments/initialize", asyncRoute(async (req, res) => {
  if (!PAYSTACK_SECRET_KEY) {
    return res.status(503).json({
      success: false,
      error: "Online payment is not configured."
    });
  }

  const reference = clean(req.body.bookingReference, 80);
  const email = clean(req.body.email, 180).toLowerCase();

  if (!reference || !validEmail(email)) {
    return res.status(400).json({
      success: false,
      error: "Booking reference and valid email are required."
    });
  }

  const { data, booking } = findCustomerBooking(reference, email);

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking reference or email was not found."
    });
  }

  if (booking.paymentStatus === "paid") {
    return res.status(409).json({
      success: false,
      error: "This booking has already been paid."
    });
  }

  if (["cancelled", "rejected"].includes(booking.status)) {
    return res.status(409).json({
      success: false,
      error: "This booking cannot accept payment."
    });
  }

  const cabin = normalizeCabin(
    booking.itinerary?.cabin || booking.cabin
  );

  const passengers = Number(booking.passengers);

  if (
    !cabin ||
    !Number.isInteger(passengers) ||
    passengers < 1 ||
    passengers > 9
  ) {
    return res.status(400).json({
      success: false,
      error: "The saved booking fare information is invalid."
    });
  }

  const totalUsd = Math.round(
    CABIN_PRICES[cabin] * passengers * 100
  ) / 100;

  const conversion = await convertUsdToNgn(totalUsd);
  const expectedKobo = Math.round(conversion.amount * 100);

  if (!Number.isSafeInteger(expectedKobo) || expectedKobo < 100) {
    return res.status(400).json({
      success: false,
      error: "The calculated payment amount is invalid."
    });
  }

  const paystackReference =
    "SNX-" + crypto.randomBytes(12).toString("hex").toUpperCase();

  const callbackUrl = PUBLIC_BASE_URL
    ? `${PUBLIC_BASE_URL}/?paystack=return`
    : undefined;

  const payload = {
    email,
    amount: expectedKobo,
    currency: "NGN",
    reference: paystackReference,

    metadata: {
      bookingReference: booking.reference,
      cabin,
      passengers,
      totalUsd
    }
  };

  if (callbackUrl) {
    payload.callback_url = callbackUrl;
  }

  const checkout = await paystackRequest(
    "/transaction/initialize",
    {
      method: "POST",
      body: JSON.stringify(payload)
    }
  );

  booking.fare = {
    ...booking.fare,
    confirmed: true,
    cabin,
    cabinName: CABIN_NAMES[cabin],
    currency: "USD",
    pricePerPassenger: CABIN_PRICES[cabin],
    passengers,
    totalUsd,
    pricingBasis: "per_passenger"
  };

  booking.totalAmount = totalUsd;
  booking.currency = "USD";

  booking.payment = {
    provider: "paystack",
    status: "pending",
    currency: "NGN",
    usdTotal: totalUsd,
    exchangeRate: conversion.rate,
    ngnTotal: expectedKobo / 100,
    expectedKobo,
    paystackReference,
    authorizationUrl: checkout.authorization_url,
    accessCode: checkout.access_code,
    initializedAt: new Date().toISOString()
  };

  booking.paymentStatus = "pending";
  booking.status = "awaiting_payment";
  booking.updatedAt = new Date().toISOString();

  writeData(data);

  res.json({
    success: true,
    message: "Paystack checkout has been created.",
    authorizationUrl: checkout.authorization_url,
    accessCode: checkout.access_code,
    reference: paystackReference,
    bookingReference: booking.reference,
    amount: expectedKobo / 100,
    amountKobo: expectedKobo,
    currency: "NGN",
    usdTotal: totalUsd,
    exchangeRate: conversion.rate
  });
}));

/* --------------------------------------------------
   CUSTOMER: VERIFY PAYSTACK PAYMENT
-------------------------------------------------- */

app.get(
  "/api/payments/verify/:reference",
  asyncRoute(async (req, res) => {
    const reference = clean(req.params.reference, 120);

    const bookingBefore = readData().bookings.find(item =>
      item.payment?.paystackReference === reference
    );

    if (!bookingBefore) {
      return res.status(404).json({
        success: false,
        error: "Payment reference was not found."
      });
    }

    const booking = await verifyAndRecordPaystackPayment(reference);

    res.json({
      success: true,
      verified: booking.paymentStatus === "paid",

      message: booking.paymentStatus === "paid"
        ? "Payment successfully verified."
        : "Payment has not been verified.",

      bookingReference: booking.reference,
      paymentStatus: booking.paymentStatus,
      bookingStatus: booking.status
    });
  })
);

/* --------------------------------------------------
   CUSTOMER: RECEIPT / TRANSFER PROOF
-------------------------------------------------- */

app.post("/api/bookings/:reference/payment-proof", (req, res) => {
  try {
    const email = clean(req.body.email, 180).toLowerCase();

    if (!validEmail(email)) {
      return res.status(400).json({
        success: false,
        error: "Enter the email used for the booking."
      });
    }

    const { data, booking } = findCustomerBooking(
      req.params.reference,
      email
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

    const receipt = saveReceipt(
      req.body.receipt,
      booking.id
    );

    booking.paymentProof = {
      receipt,
      submittedAt: new Date().toISOString()
    };

    booking.paymentStatus = "proof_submitted";
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.status(201).json({
      success: true,
      message: "Payment receipt submitted for admin review.",
      paymentStatus: booking.paymentStatus
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: clean(error.message, 300)
    });
  }
});

/* --------------------------------------------------
   CUSTOMER: REQUEST MANUAL PAYMENT DETAILS
-------------------------------------------------- */

app.post(
  "/api/bookings/:reference/payment-request",
  (req, res) => {
    const email = clean(req.body.email, 180).toLowerCase();

    if (!validEmail(email)) {
      return res.status(400).json({
        success: false,
        error: "Enter the email used for the booking."
      });
    }

    const { data, booking } = findCustomerBooking(
      req.params.reference,
      email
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
        error: "This booking is already paid."
      });
    }

    booking.paymentStatus = "details_requested";
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.json({
      success: true,
      message: "Your request for payment instructions has been received.",
      paymentStatus: booking.paymentStatus,
      paymentDetails: booking.paymentDetails || null
    });
  }
);

/* --------------------------------------------------
   CUSTOMER: MESSAGES
-------------------------------------------------- */

app.get("/api/bookings/:reference/messages", (req, res) => {
  const email = clean(req.query.email, 180).toLowerCase();

  const { booking } = findCustomerBooking(
    req.params.reference,
    email
  );

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking reference or email was not found."
    });
  }

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    messages: booking.messages || []
  });
});

app.post("/api/bookings/:reference/messages", (req, res) => {
  const email = clean(req.body.email, 180).toLowerCase();
  const message = clean(req.body.message, 2000);

  if (!validEmail(email) || message.length < 2) {
    return res.status(400).json({
      success: false,
      error: "Enter your email and a message."
    });
  }

  const { data, booking } = findCustomerBooking(
    req.params.reference,
    email
  );

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking reference or email was not found."
    });
  }

  if (!Array.isArray(booking.messages)) {
    booking.messages = [];
  }

  const item = {
    id: crypto.randomUUID(),
    sender: "customer",
    message,
    createdAt: new Date().toISOString(),
    read: false
  };

  booking.messages.push(item);
  booking.updatedAt = new Date().toISOString();

  writeData(data);

  res.status(201).json({
    success: true,
    message: "Message sent.",
    item
  });
});

/* --------------------------------------------------
   FLIGHT SEARCH: DUFFEL
-------------------------------------------------- */

app.post("/api/flights/search", asyncRoute(async (req, res) => {
  if (!DUFFEL_ACCESS_TOKEN) {
    return res.status(503).json({
      success: false,
      error: "Live flight search is not configured."
    });
  }

  const origin = clean(req.body.origin, 3).toUpperCase();
  const destination = clean(req.body.destination, 3).toUpperCase();
  const departureDate = clean(req.body.departureDate, 20);
  const returnDate = clean(req.body.returnDate, 20);
  const passengers = Number(req.body.passengers || 1);
  const cabin = normalizeCabin(req.body.cabin || "economy");

  if (
    !/^[A-Z]{3}$/.test(origin) ||
    !/^[A-Z]{3}$/.test(destination) ||
    origin === destination ||
    !/^\d{4}-\d{2}-\d{2}$/.test(departureDate)
  ) {
    return res.status(400).json({
      success: false,
      error: "Enter valid origin, destination and departure date."
    });
  }

  if (
    !Number.isInteger(passengers) ||
    passengers < 1 ||
    passengers > 9 ||
    !cabin
  ) {
    return res.status(400).json({
      success: false,
      error: "Check passenger count and cabin class."
    });
  }

  const slices = [{
    origin,
    destination,
    departure_date: departureDate
  }];

  if (returnDate) {
    slices.push({
      origin: destination,
      destination: origin,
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
          passengers: Array.from(
            { length: passengers },
            () => ({ type: "adult" })
          ),
          cabin_class: cabin,
          return_offers: true
        }
      })
    }
  );

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    return res.status(502).json({
      success: false,
      error: "The flight supplier could not complete the search."
    });
  }

  res.json({
    success: true,
    selectedCabin: cabin,
    offers: result.data?.offers || [],
    message: "Search results are not booking or ticketing confirmations."
  });
}));

/* --------------------------------------------------
   ADMIN: LIST BOOKINGS
-------------------------------------------------- */

app.get("/api/admin/bookings", requireAdmin, (req, res) => {
  const data = readData();

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    bookings: data.bookings
  });
});

/* --------------------------------------------------
   ADMIN: UPDATE BOOKING STATUS
-------------------------------------------------- */

app.patch(
  "/api/admin/bookings/:id/status",
  requireAdmin,
  (req, res) => {
    const status = clean(req.body.status, 50);

    if (!BOOKING_STATUSES.includes(status)) {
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
        error: "Booking not found."
      });
    }

    if (
      status === "ticketed" &&
      booking.paymentStatus !== "paid"
    ) {
      return res.status(409).json({
        success: false,
        error: "Verify payment before marking a booking as ticketed."
      });
    }

    booking.status = status;
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.json({
      success: true,
      message: "Booking status updated.",
      booking
    });
  }
);

/* --------------------------------------------------
   ADMIN: PAYMENT STATUS
-------------------------------------------------- */

app.patch(
  "/api/admin/bookings/:id/payment-status",
  requireAdmin,
  (req, res) => {
    const status = clean(req.body.status, 40);

    const allowed = [
      "unpaid",
      "pending",
      "paid",
      "failed",
      "refunded",
      "proof_submitted",
      "details_requested",
      "details_sent"
    ];

    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        error: "Invalid payment status."
      });
    }

    const data = readData();

    const booking = data.bookings.find(
      item => item.id === req.params.id
    );

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking not found."
      });
    }

    if (
      status === "paid" &&
      booking.payment?.provider === "paystack" &&
      booking.payment?.status !== "paid"
    ) {
      return res.status(409).json({
        success: false,
        error: "Paystack payments must be verified through Paystack before marking paid."
      });
    }

    booking.paymentStatus = status;

    booking.payment = {
      ...(booking.payment || {}),
      status
    };

    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.json({
      success: true,
      message: "Payment status updated.",
      booking
    });
  }
);

/* --------------------------------------------------
   ADMIN: PAYMENT DETAILS
-------------------------------------------------- */

app.post(
  "/api/admin/bookings/:id/payment-details",
  requireAdmin,
  asyncRoute(async (req, res) => {
    const data = readData();

    const booking = data.bookings.find(
      item => item.id === req.params.id
    );

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking not found."
      });
    }

    const bankName = clean(req.body.bankName, 100);
    const accountName = clean(req.body.accountName, 120);
    const accountNumber = clean(req.body.accountNumber, 50);
    const amount = Number(req.body.amount);
    const currency = clean(
      req.body.currency || "NGN",
      5
    ).toUpperCase();
    const instructions = clean(req.body.instructions, 500);

    if (
      !bankName ||
      !accountName ||
      !accountNumber ||
      !Number.isFinite(amount) ||
      amount <= 0
    ) {
      return res.status(400).json({
        success: false,
        error: "Enter valid bank details and amount."
      });
    }

    booking.paymentDetails = {
      bankName,
      accountName,
      accountNumber,
      amount,
      currency,
      instructions,
      createdAt: new Date().toISOString()
    };

    booking.paymentStatus = "details_sent";
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    if (RESEND_API_KEY) {
      try {
        await sendEmail({
          to: booking.customer.email,
          subject: "SkyNexa Air — Payment Instructions",

          html: `
            <h1>SkyNexa Air</h1>
            <p>Hello ${escapeHtml(booking.customer.name)},</p>
            <p>Payment instructions for booking
            <strong>${escapeHtml(booking.reference)}</strong>:</p>
            <p>Bank: ${escapeHtml(bankName)}</p>
            <p>Account name: ${escapeHtml(accountName)}</p>
            <p>Account number: ${escapeHtml(accountNumber)}</p>
            <p>Amount: ${escapeHtml(formatMoney(amount, currency))}</p>
            <p>${escapeHtml(instructions)}</p>
            <p>Payment must be verified, and your flight must still be booked and ticketed.</p>
          `
        });
      } catch (error) {
        console.error("Payment email error:", error.message);
      }
    }

    res.json({
      success: true,
      message: "Payment details saved.",
      booking
    });
  })
);

/* --------------------------------------------------
   ADMIN: CONFIRM FARE
-------------------------------------------------- */

app.post(
  "/api/admin/bookings/:id/confirm-fare",
  requireAdmin,
  (req, res) => {
    const data = readData();

    const booking = data.bookings.find(
      item => item.id === req.params.id
    );

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking not found."
      });
    }

    const cabin = normalizeCabin(
      booking.itinerary?.cabin || booking.cabin
    );

    const passengers = Number(booking.passengers);

    if (
      !cabin ||
      !Number.isInteger(passengers) ||
      passengers < 1
    ) {
      return res.status(400).json({
        success: false,
        error: "Saved booking fare information is invalid."
      });
    }

    const totalUsd = CABIN_PRICES[cabin] * passengers;

    booking.fare = {
      confirmed: true,
      cabin,
      cabinName: CABIN_NAMES[cabin],
      currency: "USD",
      pricePerPassenger: CABIN_PRICES[cabin],
      passengers,
      totalUsd,
      pricingBasis: "per_passenger"
    };

    booking.totalAmount = totalUsd;
    booking.currency = "USD";
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.json({
      success: true,
      message: "The fixed SkyNexa Air fare is confirmed.",
      booking
    });
  }
);

/* --------------------------------------------------
   ADMIN: VIEW RECEIPT
-------------------------------------------------- */

app.get(
  "/api/admin/bookings/:id/payment-receipt",
  requireAdmin,
  (req, res) => {
    const data = readData();

    const booking = data.bookings.find(
      item => item.id === req.params.id
    );

    const receipt = booking?.paymentProof?.receipt;

    if (!receipt?.filename) {
      return res.status(404).json({
        success: false,
        error: "No receipt is available."
      });
    }

    if (!/^[a-zA-Z0-9-]+\.(jpg|png|webp)$/.test(receipt.filename)) {
      return res.status(400).json({
        success: false,
        error: "Receipt filename is invalid."
      });
    }

    const filepath = path.join(
      RECEIPTS_DIR,
      receipt.filename
    );

    if (!fs.existsSync(filepath)) {
      return res.status(404).json({
        success: false,
        error: "Receipt file could not be found."
      });
    }

    res.setHeader(
      "Content-Type",
      receipt.mimeType || "application/octet-stream"
    );

    res.setHeader("Cache-Control", "no-store");
    res.sendFile(filepath);
  }
);

/* --------------------------------------------------
   ADMIN: MESSAGES
-------------------------------------------------- */

app.get(
  "/api/admin/bookings/:id/messages",
  requireAdmin,
  (req, res) => {
    const booking = readData().bookings.find(
      item => item.id === req.params.id
    );

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking not found."
      });
    }

    res.json({
      success: true,
      messages: booking.messages || []
    });
  }
);

app.post(
  "/api/admin/bookings/:id/messages",
  requireAdmin,
  (req, res) => {
    const message = clean(req.body.message, 2000);

    if (message.length < 2) {
      return res.status(400).json({
        success: false,
        error: "Enter a message."
      });
    }

    const data = readData();

    const booking = data.bookings.find(
      item => item.id === req.params.id
    );

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking not found."
      });
    }

    if (!Array.isArray(booking.messages)) {
      booking.messages = [];
    }

    const item = {
      id: crypto.randomUUID(),
      sender: "admin",
      message,
      createdAt: new Date().toISOString(),
      read: false
    };

    booking.messages.push(item);
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.status(201).json({
      success: true,
      message: "Reply sent.",
      item
    });
  }
);

/* --------------------------------------------------
   ADMIN: FLIGHT LISTINGS
-------------------------------------------------- */

app.get("/api/admin/flights", requireAdmin, (req, res) => {
  res.json({
    success: true,
    flights: readData().flights
  });
});

app.get("/api/flights", (req, res) => {
  const flights = readData().flights.filter(
    item => item.status === "published"
  );

  res.json({
    success: true,
    source: "SkyNexa Air listings",
    verifiedAirlineInventory: false,
    flights
  });
});

app.get("/api/flights/listings", (req, res) => {
  const flights = readData().flights.filter(
    item => item.status === "published"
  );

  res.json({
    success: true,
    source: "SkyNexa Air listings",
    verifiedAirlineInventory: false,
    flights
  });
});

app.post("/api/admin/flights", requireAdmin, (req, res) => {
  const body = req.body || {};

  const flight = {
    id: crypto.randomUUID(),
    airline: clean(body.airline, 100),
    flightNumber: clean(body.flightNumber, 30),
    origin: clean(body.origin, 10).toUpperCase(),
    destination: clean(body.destination, 10).toUpperCase(),
    departureDate: clean(body.departureDate, 20),
    returnDate: clean(body.returnDate, 20),
    departureTime: clean(body.departureTime, 20),
    arrivalTime: clean(body.arrivalTime, 20),
    status: body.status === "published" ? "published" : "draft",
    createdAt: new Date().toISOString()
  };

  if (
    !flight.airline ||
    !/^[A-Z]{3}$/.test(flight.origin) ||
    !/^[A-Z]{3}$/.test(flight.destination)
  ) {
    return res.status(400).json({
      success: false,
      error: "Enter an airline and valid three-letter airport codes."
    });
  }

  const data = readData();

  data.flights.unshift(flight);
  writeData(data);

  res.status(201).json({
    success: true,
    flight
  });
});

app.patch("/api/admin/flights/:id", requireAdmin, (req, res) => {
  const data = readData();

  const flight = data.flights.find(
    item => item.id === req.params.id
  );

  if (!flight) {
    return res.status(404).json({
      success: false,
      error: "Flight listing not found."
    });
  }

  const fields = [
    "airline",
    "flightNumber",
    "origin",
    "destination",
    "departureDate",
    "returnDate",
    "departureTime",
    "arrivalTime",
    "status"
  ];

  for (const field of fields) {
    if (req.body[field] !== undefined) {
      flight[field] = clean(req.body[field], 150);
    }
  }

  if (flight.status !== "published") {
    flight.status = "draft";
  }

  flight.updatedAt = new Date().toISOString();

  writeData(data);

  res.json({
    success: true,
    flight
  });
});

app.delete("/api/admin/flights/:id", requireAdmin, (req, res) => {
  const data = readData();
  const before = data.flights.length;

  data.flights = data.flights.filter(
    item => item.id !== req.params.id
  );

  if (data.flights.length === before) {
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

/* --------------------------------------------------
   ERROR HANDLER
-------------------------------------------------- */

app.use((error, req, res, next) => {
  console.error("SkyNexa API error:", error);

  if (res.headersSent) {
    return next(error);
  }

  res.status(500).json({
    success: false,
    error: "The server could not complete this request."
  });
});

/* --------------------------------------------------
   START SERVER
-------------------------------------------------- */

app.listen(PORT, () => {
  console.log(`SkyNexa Air server running on port ${PORT}`);
});
