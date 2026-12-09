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

// Cabin classes only. Actual fares must be verified with the flight supplier.
const CABIN_CLASSES = [
  "economy",
  "premium_economy",
  "business",
  "first_class"
];

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const PAYSTACK_API = "https://api.paystack.co";

const RATE_API = "https://open.er-api.com/v6/latest/USD";

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "skynexa-data.json");
const RECEIPTS_DIR = path.join(DATA_DIR, "payment-receipts");

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

app.set("trust proxy", 1);

// Paystack signs the exact raw webhook body. This route must be registered
// before express.json() so the original request bytes remain available.
app.post(
  "/api/paystack/webhook",
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req, res) => {
    if (!PAYSTACK_SECRET_KEY) return res.sendStatus(503);

    const signature = req.headers["x-paystack-signature"];
    if (typeof signature !== "string" || !Buffer.isBuffer(req.body)) {
      return res.sendStatus(400);
    }

    const expected = crypto
      .createHmac("sha512", PAYSTACK_SECRET_KEY)
      .update(req.body)
      .digest("hex");

    const suppliedBuffer = Buffer.from(signature, "utf8");
    const expectedBuffer = Buffer.from(expected, "utf8");
    if (
      suppliedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)
    ) {
      return res.sendStatus(401);
    }

    try {
      const event = JSON.parse(req.body.toString("utf8"));
      if (event.event === "charge.success" && event.data?.reference) {
        await verifyAndRecordPaystackPayment(String(event.data.reference));
      }
      return res.sendStatus(200);
    } catch (error) {
      console.error("Paystack webhook processing error:", error);
      return res.sendStatus(500);
    }
  }
);

app.use(express.json({ limit: "8mb" }));

// --------------------------------------------------
// RESEND EMAIL NOTIFICATIONS
// --------------------------------------------------

function escapeEmailHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

async function sendSkyNexaEmail({ to, subject, html }) {
  if (!RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is missing from Render.");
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

  const result = await response.json();

  if (!response.ok) {
    throw new Error(result.message || "Resend could not send the email.");
  }

  return result;
}

function createPaymentEmail(booking) {
  const details = booking.paymentDetails;

  return `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033">
      <div style="background:#071b35;padding:25px;color:white">
        <h1 style="margin:0">SkyNexa Air</h1>
        <p>Payment instructions for your booking</p>
      </div>

      <div style="padding:24px">
        <h2>Bank details provided</h2>
        <p>Hello ${escapeEmailHtml(booking.customer.name)},</p>

        <p>Your payment instructions are now available for booking
        <strong>${escapeEmailHtml(booking.reference)}</strong>.</p>

        <div style="background:#f2f5f9;padding:18px;border-radius:10px">
          <p><strong>Bank:</strong> ${escapeEmailHtml(details.bankName)}</p>
          <p><strong>Account name:</strong> ${escapeEmailHtml(details.accountName)}</p>
          <p><strong>Account number:</strong> ${escapeEmailHtml(details.accountNumber)}</p>
          <p><strong>Amount:</strong> ${escapeEmailHtml(formatMoney(details.amount, details.currency))}</p>
          <p><strong>Instructions:</strong> ${escapeEmailHtml(details.instructions || "Please use your booking reference as the payment description.")}</p>
        </div>

        <p>Please visit the SkyNexa Air website and check your booking using your booking reference and email address.</p>

        <p><strong>Important:</strong> Receiving these payment details does not confirm your ticket. Payment must be manually verified, and your flight must be successfully booked and ticketed.</p>

        <p>Thank you for choosing SkyNexa Air.</p>
      </div>
    </div>
  `;
}

// --------------------------------------------------
// CURRENCY SETTINGS
// --------------------------------------------------

const CURRENCIES = {
  US: "USD", NG: "NGN", GB: "GBP", IL: "ILS", CA: "CAD", AU: "AUD",
  EU: "EUR", FR: "EUR", DE: "EUR", IT: "EUR", ES: "EUR", NL: "EUR",
  IE: "EUR", GH: "GHS", ZA: "ZAR", KE: "KES", UG: "UGX", IN: "INR",
  AE: "AED", SA: "SAR", CH: "CHF", JP: "JPY", CN: "CNY", BR: "BRL",
  MX: "MXN", SG: "SGD", NZ: "NZD", TR: "TRY"
};

const CURRENCY_SYMBOLS = {
  USD: "$", NGN: "₦", GBP: "£", EUR: "€", ILS: "₪", CAD: "CA$",
  AUD: "A$", GHS: "GH₵", ZAR: "R", KES: "KSh", UGX: "USh",
  INR: "₹", AED: "د.إ", SAR: "﷼", CHF: "CHF", JPY: "¥",
  CNY: "¥", BRL: "R$", MXN: "MX$", SGD: "S$", NZD: "NZ$", TRY: "₺"
};

function clean(value, max = 300) {
  return String(value ?? "").trim().slice(0, max);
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

function formatMoney(amount, currency) {
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency
  }).format(amount);
}

// --------------------------------------------------
// CABIN FARE CALCULATION
// --------------------------------------------------

function normalizeCabin(value) {
  const cabin = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  return CABIN_CLASSES.includes(cabin) ? cabin : null;
}

// Do not estimate or advertise a fare before supplier confirmation.
function estimateFare() {
  return null;
}

// --------------------------------------------------
// DATA STORAGE
// --------------------------------------------------

function ensureDataFile() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });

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
            paymentProof: booking.paymentProof || null,
            messages: Array.isArray(booking.messages)
              ? booking.messages
              : []
          }))
        : []
    };
  } catch (error) {
    console.error("Data read error:", error);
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
// PRIVATE RECEIPT IMAGE VALIDATION AND STORAGE
// --------------------------------------------------

function decodeReceipt(dataUrl) {
  if (typeof dataUrl !== "string") {
    throw new Error("Please select a receipt image.");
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
    throw new Error("The uploaded receipt image is invalid.");
  }

  let valid = false;

  if (mimeType === "image/jpeg") {
    valid = buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff;
  }

  if (mimeType === "image/png") {
    valid = buffer.length >= 8 &&
      buffer.subarray(0, 8).equals(
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
      );
  }

  if (mimeType === "image/webp") {
    valid = buffer.length >= 12 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP";
  }

  if (!valid) {
    throw new Error("The receipt file does not match its image format.");
  }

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
  const filepath = path.join(RECEIPTS_DIR, filename);

  fs.writeFileSync(filepath, buffer, { flag: "wx" });

  return {
    filename,
    mimeType,
    size: buffer.length,
    submittedAt: new Date().toISOString()
  };
}

function deleteReceiptFile(receipt) {
  if (!receipt?.filename) return;

  if (!/^[a-zA-Z0-9-]+\.(jpg|png|webp)$/.test(receipt.filename)) {
    return;
  }

  const filepath = path.join(RECEIPTS_DIR, receipt.filename);

  try {
    if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
  } catch (error) {
    console.error("Receipt cleanup error:", error);
  }
}

// --------------------------------------------------
// ADMIN SECURITY
// --------------------------------------------------

function requireAdmin(req, res, next) {
  if (!ADMIN_API_KEY) {
    return res.status(503).json({
      success: false,
      error: "Admin access is not configured in Render."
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
  function findCustomerBooking(reference, email) {
  const data = readData();

  const booking = data.bookings.find(item =>
    String(item.reference).toUpperCase() === String(reference).toUpperCase() &&
    String(item.customer?.email).toLowerCase() === String(email).toLowerCase()
  );

  return { data, booking };
}

// --------------------------------------------------
// HEALTH
// --------------------------------------------------

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "SkyNexa Air",
    bookingSystem: "Supplier-confirmed fares with Paystack checkout",
    paystack: PAYSTACK_SECRET_KEY ? "configured" : "not_configured",
    receiptUploads: "enabled",
    messaging: "enabled",
    emailNotifications: RESEND_API_KEY ? "configured" : "not_configured"
  });
});

// --------------------------------------------------
// ADMIN: TEST RESEND EMAIL
// --------------------------------------------------

app.post("/api/admin/test-email", requireAdmin, async (req, res) => {
  const to = clean(req.body.to, 180).toLowerCase();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return res.status(400).json({
      success: false,
      error: "Enter a valid test recipient email address."
    });
  }

  try {
    const result = await sendSkyNexaEmail({
      to,
      subject: "SkyNexa Air — Email Test",
      html: `
        <div style="font-family:Arial,sans-serif;padding:25px">
          <h1>SkyNexa Air</h1>
          <h2>Email test successful</h2>
          <p>Your SkyNexa Air email notification connection is working.</p>
        </div>
      `
    });

    res.json({
      success: true,
      message: "Test email accepted by Resend.",
      emailId: result.id || null
    });
  } catch (error) {
    console.error("Test email error:", error);

    res.status(502).json({
      success: false,
      error: clean(error.message, 300)
    });
  }
});

// --------------------------------------------------
// CURRENCY
// --------------------------------------------------

let cachedRates = null;
let ratesUpdatedAt = 0;

async function getExchangeRates() {
  if (cachedRates && Date.now() - ratesUpdatedAt < 3600000) {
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
  ratesUpdatedAt = Date.now();

  return cachedRates;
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

    if (!rates[currency]) {
      return res.status(400).json({ error: "Currency is not supported." });
    }

    const converted = Number((amount * rates[currency]).toFixed(2));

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
  const flights = readData().flights.filter(f => f.status === "published");

  res.json({
    success: true,
    source: "SkyNexa-managed listings",
    verifiedAirlineInventory: false,
    flights
  });
});

app.get("/api/flights/listings", (req, res) => {
  const flights = readData().flights.filter(f => f.status === "published");

  res.json({
    success: true,
    source: "SkyNexa-managed listings",
    verifiedAirlineInventory: false,
    flights
  });
});

// --------------------------------------------------
// CUSTOMER: CREATE BOOKING REQUEST
// --------------------------------------------------

app.post("/api/bookings", (req, res) => {
  try {
    const {
      flightId,
      name,
      email,
      phone,
      passengers = 1,
      notes = "",
      origin,
      destination,
      originCity,
      destinationCity,
      departureDate,
      returnDate,
      cabin = "economy",
      passengerDetails = []
    } = req.body;

    if (!name || !email || !phone) {
      return res.status(400).json({
        success: false,
        error: "Full name, email address and phone number are required."
      });
    }

    const count = Number(passengers);

    if (!Number.isInteger(count) || count < 1 || count > 9) {
      return res.status(400).json({
        success: false,
        error: "Passenger count must be between 1 and 9."
      });
    }

    const selectedCabin = normalizeCabin(cabin);

    if (!selectedCabin) {
      return res.status(400).json({
        success: false,
        error: "Please select a valid cabin class."
      });
    }

    const data = readData();

    let flight = null;
    let itinerary;
    const totalAmount = null;
    const currency = null;
    const fareType = "awaiting_supplier_confirmation";

    if (flightId) {
      flight = data.flights.find(item =>
        item.id === String(flightId) && item.status === "published"
      );

      if (!flight) {
        return res.status(404).json({
          success: false,
          error: "Selected flight listing is unavailable."
        });
      }

      itinerary = {
        origin: flight.origin,
        destination: flight.destination,
        departureDate: flight.departureDate,
        returnDate: flight.returnDate || "",
        cabin: selectedCabin
      };
    } else {
      const from = clean(origin, 10).toUpperCase();
      const to = clean(destination, 10).toUpperCase();
      const depart = clean(departureDate, 30);

      if (!from || !to || !depart) {
        return res.status(400).json({
          success: false,
          error: "Origin, destination and departure date are required."
        });
      }

      if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) {
        return res.status(400).json({
          success: false,
          error: "Enter valid three-letter airport codes."
        });
      }

      if (from === to) {
        return res.status(400).json({
          success: false,
          error: "Origin and destination cannot be the same."
        });
      }

      if (!/^\d{4}-\d{2}-\d{2}$/.test(depart)) {
        return res.status(400).json({
          success: false,
          error: "Enter a valid departure date."
        });
      }

      itinerary = {
        origin: from,
        destination: to,
        originCity: clean(originCity, 100),
        destinationCity: clean(destinationCity, 100),
        departureDate: depart,
        returnDate: clean(returnDate, 30),
        cabin: selectedCabin
      };
    }

    const booking = {
      id: crypto.randomUUID(),
      reference: "SNX-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
      flightId: flight?.id || null,

      flight: flight || {
        airline: "Awaiting supplier confirmation",
        flightNumber: "To be confirmed",
        origin: itinerary.origin,
        destination: itinerary.destination,
        departureDate: itinerary.departureDate,
        departureTime: "",
        arrivalTime: ""
      },

      itinerary,

      customer: {
        name: clean(name, 120),
        email: clean(email, 180).toLowerCase(),
        phone: clean(phone, 50)
      },

      passengers: count,

      passengerDetails: Array.isArray(passengerDetails)
        ? passengerDetails.slice(0, 9).map(person => ({
            name: clean(person.name, 120),
            dateOfBirth: clean(person.dateOfBirth, 20)
          }))
        : [],

      notes: clean(notes, 1500),

      cabin: selectedCabin,
      pricePerPassenger: null,
      totalAmount,
      currency,
      fareType,

      status: "pending",
      paymentStatus: "not_requested",
      paymentDetails: null,
      paymentProof: null,
      messages: [],
      createdAt: new Date().toISOString()
    };

    data.bookings.unshift(booking);
    writeData(data);

    res.status(201).json({
      success: true,
      message: "Your travel booking request has been received. Your ticket is not yet confirmed.",

      booking: {
        id: booking.id,
        reference: booking.reference,
        status: booking.status,
        paymentStatus: booking.paymentStatus,
        cabin: booking.cabin,
        passengers: booking.passengers,
        pricePerPassenger: null,
        totalAmount: null,
        currency: null,
        fareType: "awaiting_supplier_confirmation",
        itinerary: booking.itinerary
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

  const { data, booking } = findCustomerBooking(req.params.reference, email);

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
      : "Your request has been sent. Please wait for SkyNexa Air to provide payment instructions.",
    paymentStatus: booking.paymentStatus,
    paymentDetails: booking.paymentDetails
  });
});

// --------------------------------------------------
// CUSTOMER: CHECK BOOKING
// --------------------------------------------------

app.get("/api/bookings/:reference", (req, res) => {
  const email = clean(req.query.email, 180).toLowerCase();

  if (!email) {
    return res.status(400).json({
      success: false,
      error: "Email address is required."
    });
  }

  const { booking } = findCustomerBooking(req.params.reference, email);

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
      reference: booking.reference,
      customer: booking.customer,
      flight: booking.flight,
      itinerary: booking.itinerary || null,
      passengers: booking.passengers,
      passengerDetails: booking.passengerDetails || [],
      cabin: booking.cabin || booking.itinerary?.cabin || "economy",
      pricePerPassenger: booking.pricePerPassenger || null,
      totalAmount: booking.totalAmount,
      currency: booking.currency,
      fareType: booking.fareType,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
      paymentDetails: booking.paymentDetails,

      messages: Array.isArray(booking.messages)
        ? booking.messages
        : [],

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

// --------------------------------------------------
// CUSTOMER: VIEW BOOKING CONVERSATION
// --------------------------------------------------

app.get("/api/bookings/:reference/messages", (req, res) => {
  const email = clean(req.query.email, 180).toLowerCase();

  if (!email) {
    return res.status(400).json({
      success: false,
      error: "Email address is required."
    });
  }

  const { booking } = findCustomerBooking(req.params.reference, email);

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking reference or email was not found."
    });
  }

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    messages: Array.isArray(booking.messages)
      ? booking.messages
      : []
  });
});

// --------------------------------------------------
// CUSTOMER: SEND FOLLOW-UP MESSAGE
// --------------------------------------------------

app.post("/api/bookings/:reference/messages", (req, res) => {
  const email = clean(req.body.email, 180).toLowerCase();
  const message = clean(req.body.message, 2000);

  if (!email || message.length < 2) {
    return res.status(400).json({
      success: false,
      error: "Enter your email address and a message."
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

  const newMessage = {
    id: crypto.randomUUID(),
    sender: "customer",
    message,
    createdAt: new Date().toISOString(),
    read: false
  };

  booking.messages.push(newMessage);
  writeData(data);

  res.status(201).json({
    success: true,
    message: "Your message has been sent to SkyNexa Air.",
    item: newMessage
  });
});

// --------------------------------------------------
// ADMIN: REPLY TO CUSTOMER MESSAGE
// --------------------------------------------------

app.post(
  "/api/admin/bookings/:id/messages",
  requireAdmin,
  async (req, res) => {
    const message = clean(req.body.message, 2000);

    if (message.length < 2) {
      return res.status(400).json({
        success: false,
        error: "Enter a message before sending."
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

    if (!Array.isArray(booking.messages)) {
      booking.messages = [];
    }

    const reply = {
      id: crypto.randomUUID(),
      sender: "admin",
      message,
      createdAt: new Date().toISOString(),
      read: false
    };

    booking.messages.push(reply);

    // Save the reply before attempting email delivery.
    writeData(data);

    let emailSent = false;
    let emailError = null;

    try {
      await sendSkyNexaEmail({
        to: booking.customer.email,
        subject: `SkyNexa Air — New response for ${booking.reference}`,
        html: `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033">
            <div style="background:#071b35;padding:24px;color:white">
              <h1>SkyNexa Air</h1>
              <p>Booking support response</p>
            </div>
            <div style="padding:24px">
              <h2>A new message is available</h2>
              <p>Your booking reference:
                <strong>${escapeEmailHtml(booking.reference)}</strong>
              </p>
              <div style="background:#f2f5f9;padding:18px;border-radius:10px;white-space:pre-wrap">
                ${escapeEmailHtml(message)}
              </div>
              <p>Visit the SkyNexa Air website and check your booking to view your conversation.</p>
            </div>
          </div>
        `
      });

      emailSent = true;
    } catch (error) {
      console.error("Customer reply email failed:", error);
      emailError = clean(error.message, 300);
    }

    res.status(201).json({
      success: true,
      message: emailSent
        ? "Your reply has been saved and the email was accepted by Resend."
        : "Your reply has been saved, but the email could not be sent.",
      emailSent,
      emailError
    });
  }
);

// --------------------------------------------------
// CUSTOMER: SUBMIT TRANSFER REFERENCE AND RECEIPT PHOTO
// --------------------------------------------------

app.post("/api/bookings/:reference/payment-proof", (req, res) => {
  try {
    const email = clean(req.body.email, 180).toLowerCase();
    const payerName = clean(req.body.payerName, 120);
    const transferReference = clean(req.body.transferReference, 150);
    const receiptDataUrl = req.body.receiptDataUrl;

    if (!email || !payerName || !transferReference || !receiptDataUrl) {
      return res.status(400).json({
        success: false,
        error: "Email, payer name, transfer reference and receipt photo are required."
      });
    }

    const { data, booking } = findCustomerBooking(req.params.reference, email);

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking reference or email was not found."
      });
    }

    if (!booking.paymentDetails) {
      return res.status(409).json({
        success: false,
        error: "Payment details have not yet been sent."
      });
    }

    if (booking.paymentStatus === "paid") {
      return res.status(409).json({
        success: false,
        error: "This payment is already confirmed."
      });
    }

    const receipt = saveReceipt(receiptDataUrl, booking.id);

    if (booking.paymentProof?.receipt) {
      deleteReceiptFile(booking.paymentProof.receipt);
    }

    booking.paymentProof = {
      payerName,
      transferReference,
      submittedAt: new Date().toISOString(),
      receipt
    };

    booking.paymentStatus = "proof_submitted";

    writeData(data);

    res.json({
      success: true,
      message: "Your transfer reference and receipt photo have been received. Payment is awaiting manual verification."
    });
  } catch (error) {
    console.error("Payment receipt upload error:", error);

    res.status(400).json({
      success: false,
      error: error.message || "Unable to upload payment receipt."
    });
  }
});

// --------------------------------------------------
// ADMIN: FLIGHT LISTING MANAGEMENT
// --------------------------------------------------

app.get("/api/admin/flights", requireAdmin, (req, res) => {
  res.json({
    success: true,
    flights: readData().flights
  });
});

app.post("/api/admin/flights", requireAdmin, (req, res) => {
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
    !airline || !flightNumber || !origin || !destination ||
    !departureDate || price === undefined
  ) {
    return res.status(400).json({
      success: false,
      error: "Complete all required flight details."
    });
  }

  const amount = Number(price);

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({
      error: "Enter a valid flight price."
    });
  }

  if (!["published", "draft", "cancelled"].includes(status)) {
    return res.status(400).json({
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
});

app.put("/api/admin/flights/:id", requireAdmin, (req, res) => {
  const data = readData();
  const flight = data.flights.find(item => item.id === req.params.id);

  if (!flight) {
    return res.status(404).json({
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
      flight[field] = req.body[field];
    }
  }

  if (req.body.price !== undefined) {
    const price = Number(req.body.price);

    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({
        error: "Enter a valid flight price."
      });
    }

    flight.price = Number(price.toFixed(2));
  }

  if (
    req.body.status !== undefined &&
    !["published", "draft", "cancelled"].includes(req.body.status)
  ) {
    return res.status(400).json({
      error: "Invalid flight status."
    });
  }

  if (req.body.origin !== undefined) {
    flight.origin = clean(req.body.origin, 10).toUpperCase();
  }

  if (req.body.destination !== undefined) {
    flight.destination = clean(req.body.destination, 10).toUpperCase();
  }

  writeData(data);

  res.json({
    success: true,
    message: "Flight listing updated.",
    flight
  });
});

app.delete("/api/admin/flights/:id", requireAdmin, (req, res) => {
  const data = readData();
  const before = data.flights.length;

  data.flights = data.flights.filter(item => item.id !== req.params.id);

  if (data.flights.length === before) {
    return res.status(404).json({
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
// ADMIN: VIEW BOOKINGS
// --------------------------------------------------

app.get("/api/admin/bookings", requireAdmin, (req, res) => {
  const bookings = readData().bookings.map(booking => ({
    ...booking,

    messages: Array.isArray(booking.messages)
      ? booking.messages
      : [],

    paymentProof: booking.paymentProof
      ? {
          payerName: booking.paymentProof.payerName,
          transferReference: booking.paymentProof.transferReference,
          submittedAt: booking.paymentProof.submittedAt,

          receipt: booking.paymentProof.receipt
            ? {
                submittedAt: booking.paymentProof.receipt.submittedAt,
                mimeType: booking.paymentProof.receipt.mimeType,
                size: booking.paymentProof.receipt.size
              }
            : null
        }
      : null
  }));

  res.json({
    success: true,
    bookings
  });
});

// --------------------------------------------------
// ADMIN: VIEW A PRIVATE PAYMENT RECEIPT
// --------------------------------------------------

app.get("/api/admin/bookings/:id/payment-receipt", requireAdmin, (req, res) => {
  const data = readData();
  const booking = data.bookings.find(item => item.id === req.params.id);
  const receipt = booking?.paymentProof?.receipt;

  if (!receipt?.filename) {
    return res.status(404).json({
      success: false,
      error: "No receipt photo was uploaded for this booking."
    });
  }

  if (!/^[a-zA-Z0-9-]+\.(jpg|png|webp)$/.test(receipt.filename)) {
    return res.status(400).json({
      success: false,
      error: "Receipt file reference is invalid."
    });
  }

  const filepath = path.join(RECEIPTS_DIR, receipt.filename);

  if (!fs.existsSync(filepath)) {
    return res.status(404).json({
      success: false,
      error: "Receipt image is unavailable. Check your Render storage configuration."
    });
  }

  res.setHeader("Content-Type", receipt.mimeType);
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  res.sendFile(filepath);
});

// --------------------------------------------------
// ADMIN: CONFIRM SUPPLIER FARE FOR PAYSTACK
// --------------------------------------------------

app.post("/api/admin/bookings/:id/confirm-fare", requireAdmin, (req, res) => {
  const amount = Number(req.body.amount);
  const currency = clean(req.body.currency || "NGN", 5).toUpperCase();

  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
    return res.status(400).json({
      success: false,
      error: "Enter a valid supplier-confirmed fare."
    });
  }

  if (currency !== "NGN") {
    return res.status(400).json({
      success: false,
      error: "Paystack checkout is currently configured for NGN payments only."
    });
  }

  const data = readData();
  const booking = data.bookings.find(item => item.id === req.params.id);

  if (!booking) {
    return res.status(404).json({ success: false, error: "Booking request not found." });
  }

  if (booking.paymentStatus === "paid") {
    return res.status(409).json({ success: false, error: "This booking is already paid." });
  }

  booking.totalAmount = Number(amount.toFixed(2));
  booking.currency = currency;
  booking.fareType = "supplier_confirmed";
  booking.paymentDetails = {
    amount: booking.totalAmount,
    currency,
    supplierVerified: true,
    paymentMethod: "paystack",
    confirmedAt: new Date().toISOString()
  };
  booking.paymentStatus = "details_sent";
  booking.paystackPayment = booking.paystackPayment || null;
  writeData(data);

  res.json({
    success: true,
    message: "Supplier-confirmed fare saved. The customer can now pay securely with Paystack.",
    amount: booking.totalAmount,
    currency
  });
});

// --------------------------------------------------
// ADMIN: SEND PAYMENT DETAILS AND EMAIL CUSTOMER
// --------------------------------------------------

app.post("/api/admin/bookings/:id/payment-details", requireAdmin, async (req, res) => {
  const bankName = clean(req.body.bankName, 100);
  const accountName = clean(req.body.accountName, 120);
  const accountNumber = clean(req.body.accountNumber, 40);
  const instructions = clean(req.body.instructions, 500);
  const amount = Number(req.body.amount);
  const currency = clean(req.body.currency || "NGN", 5).toUpperCase();

  if (!bankName || !accountName || !accountNumber) {
    return res.status(400).json({
      success: false,
      error: "Bank name, account name and account number are required."
    });
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({
      success: false,
      error: "Enter the confirmed payment amount."
    });
  }

  if (!/^[A-Z]{3}$/.test(currency)) {
    return res.status(400).json({
      success: false,
      error: "Enter a valid three-letter currency code."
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

  booking.totalAmount = Number(amount.toFixed(2));
  booking.currency = currency;

  booking.paymentDetails = {
    bankName,
    accountName,
    accountNumber,
    instructions,
    amount: booking.totalAmount,
    currency,
    supplierVerified: true,
    paymentMethod: "manual_or_paystack",
    sentAt: new Date().toISOString()
  };

  booking.paymentStatus = "details_sent";

  // Save payment details before sending email.
  writeData(data);

  let emailSent = false;
  let emailError = null;

  try {
    const emailResult = await sendSkyNexaEmail({
      to: booking.customer.email,
      subject: `SkyNexa Air — Payment Details for ${booking.reference}`,
      html: createPaymentEmail(booking)
    });

    emailSent = true;

    booking.emailNotification = {
      status: "sent",
      sentAt: new Date().toISOString(),
      messageId: emailResult.id || null
    };
  } catch (error) {
    console.error("SkyNexa payment email error:", error);

    emailError = error.message;

    booking.emailNotification = {
      status: "failed",
      attemptedAt: new Date().toISOString(),
      error: clean(error.message, 300)
    };
  }

  writeData(data);

  res.json({
    success: true,
    message: emailSent
      ? "Bank details saved and customer email sent."
      : "Bank details saved, but the email could not be sent. The customer can still view the details on the website.",
    emailSent,
    emailError
  });
});

// --------------------------------------------------
// ADMIN: VERIFY PAYMENT MANUALLY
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
      error: "Booking request not found."
    });
  }

  if (status === "paid" && !booking.paymentProof) {
    return res.status(409).json({
      success: false,
      error: "The customer must submit payment evidence before payment can be confirmed."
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
// ADMIN: UPDATE BOOKING STATUS
// --------------------------------------------------

app.patch("/api/admin/bookings/:id/status", requireAdmin, (req, res) => {
  const allowed = [
    "pending", "under_review", "approved", "rejected", "cancelled"
  ];
// --------------------------------------------------
// ADMIN: UPDATE BOOKING STATUS
// --------------------------------------------------

app.patch("/api/admin/bookings/:id/status", requireAdmin, (req, res) => {
  const allowed = [
    "pending", "under_review", "approved", "rejected", "cancelled"
  ];

  const status = String(req.body.status || "");

  if (!allowed.includes(status)) {
    return res.status(400).json({
      error: "Invalid booking status."
    });
  }

  const data = readData();
  const booking = data.bookings.find(item => item.id === req.params.id);

  if (!booking) {
    return res.status(404).json({
      error: "Booking request not found."
    });
  }

  if (status === "approved" && booking.paymentStatus !== "paid") {
    return res.status(409).json({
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
// OPTIONAL DUFFEL SEARCH
// --------------------------------------------------

app.post("/api/flights/search", async (req, res) => {
  try {
    if (!DUFFEL_ACCESS_TOKEN) {
      return res.status(503).json({
        error: "Live flight search is not enabled."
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

    const selectedCabin = normalizeCabin(cabin);

    if (!selectedCabin) {
      return res.status(400).json({
        error: "Please select a valid cabin class."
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

    const response = await fetch("https://api.duffel.com/air/offer_requests", {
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
            { length: count },
            () => ({ type: "adult" })
          ),
          cabin_class: selectedCabin,
          return_offers: true
        }
      })
    });

    const result = await response.json();

    if (!response.ok) {
      return res.status(400).json({
        error: "Flight provider search failed."
      });
    }

    res.json({
      success: true,
      detectedCountry: getCountryCode(req),
      displayCurrency: getCustomerCurrency(req),
      selectedCabin,
      offers: result.data?.offers || [],
      message: "Supplier offers require verification and are not booking confirmations."
    });
  } catch (error) {
    console.error("Flight search error:", error);

    res.status(500).json({
      error: "Unable to search flights."
    });
  }
});

// --------------------------------------------------
// PAYSTACK LIVE CHECKOUT AND SERVER-SIDE VERIFICATION
// --------------------------------------------------

async function paystackRequest(endpoint, options = {}) {
  if (!PAYSTACK_SECRET_KEY) {
    throw new Error("PAYSTACK_SECRET_KEY is not configured in Render.");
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
  const data = readData();

  const booking = data.bookings.find(item =>
    item.paystackPayment?.reference === reference
  );

  if (!booking) {
    console.warn("Paystack reference does not match a SkyNexa booking.");
    return { matched: false };
  }

  const expectedAmountKobo = Math.round(
    Number(booking.paystackPayment.amount) * 100
  );

  const transaction = await paystackRequest(
    `/transaction/verify/${encodeURIComponent(reference)}`,
    { method: "GET" }
  );

  const valid =
    transaction.status === "success" &&
    transaction.reference === reference &&
    transaction.amount === expectedAmountKobo &&
    transaction.currency === "NGN" &&
    String(transaction.customer?.email || "").toLowerCase() ===
      String(booking.customer.email).toLowerCase();

  if (!valid) {
    booking.paystackPayment.lastVerification = {
      status: transaction.status || "unverified",
      verifiedAt: new Date().toISOString(),
      amountMatched: transaction.amount === expectedAmountKobo,
      currencyMatched: transaction.currency === "NGN",
      emailMatched:
        String(transaction.customer?.email || "").toLowerCase() ===
        String(booking.customer.email).toLowerCase()
    };

    writeData(data);

    return { matched: true, paid: false };
  }

  if (booking.paymentStatus !== "paid") {
    booking.paymentStatus = "paid";
    booking.paymentVerifiedAt = new Date().toISOString();
    booking.paymentVerifiedBy = "paystack_server_verification";
  }

  booking.paystackPayment.status = "success";
  booking.paystackPayment.channel = transaction.channel || null;
  booking.paystackPayment.paidAt = transaction.paid_at || null;
  booking.paystackPayment.transactionId = transaction.id || null;
  booking.paystackPayment.verifiedAt = new Date().toISOString();
  booking.paymentProof = booking.paymentProof || null;

  writeData(data);

  return {
    matched: true,
    paid: true,
    bookingReference: booking.reference
  };
}

app.post("/api/payments/initialize", async (req, res) => {
  try {
    const reference = clean(req.body.reference, 40).toUpperCase();
    const email = clean(req.body.email, 180).toLowerCase();

    if (!reference || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
      return res.status(400).json({
        success: false,
        error: "Enter your booking reference and booking email address."
      });
    }

    if (!PAYSTACK_SECRET_KEY) {
      return res.status(503).json({
        success: false,
        error: "Online payment is not configured yet. Please contact SkyNexa Air."
      });
    }

    const data = readData();

    const booking = data.bookings.find(item =>
      String(item.reference).toUpperCase() === reference &&
      String(item.customer?.email).toLowerCase() === email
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

    if (
      !booking.paymentDetails?.supplierVerified ||
      booking.paymentDetails.currency !== "NGN" ||
      !Number.isFinite(Number(booking.paymentDetails.amount)) ||
      Number(booking.paymentDetails.amount) <= 0
    ) {
      return res.status(409).json({
        success: false,
        error: "The supplier fare has not yet been confirmed. Please wait for SkyNexa Air."
      });
    }

    const amount = Number(booking.paymentDetails.amount);
    const amountKobo = Math.round(amount * 100);

    if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
      return res.status(400).json({
        success: false,
        error: "The confirmed payment amount is invalid."
      });
    }

    const payReference =
      `SNX-${booking.id.replace(/-/g, "").slice(0, 12)}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

    const baseUrl =
      PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`;

    const callbackUrl = `${baseUrl}/?paystack=return`;

    const initialized = await paystackRequest("/transaction/initialize", {
      method: "POST",
      body: JSON.stringify({
        email: booking.customer.email,
        amount: amountKobo,
        currency: "NGN",
        reference: payReference,
        callback_url: callbackUrl,
        metadata: {
          booking_reference: booking.reference,
          booking_id: booking.id,
          service: "SkyNexa Air flight booking"
        }
      })
    });

    booking.paystackPayment = {
      reference: initialized.reference,
      amount,
      amountKobo,
      currency: "NGN",
      status: "initialized",
      initializedAt: new Date().toISOString()
    };

    writeData(data);

    res.json({
      success: true,
      authorizationUrl: initialized.authorization_url,
      accessCode: initialized.access_code,
      reference: initialized.reference
    });
  } catch (error) {
    console.error("Paystack initialization error:", error);

    res.status(502).json({
      success: false,
      error: clean(error.message || "Unable to start Paystack checkout.", 300)
    });
  }
});

app.get("/api/payments/verify/:reference", async (req, res) => {
  try {
    const reference = clean(req.params.reference, 80);

    if (!reference) {
      return res.status(400).json({
        success: false,
        error: "Payment reference is required."
      });
    }

    const result = await verifyAndRecordPaystackPayment(reference);

    if (!result.matched) {
      return res.status(404).json({
        success: false,
        error: "Payment reference was not found."
      });
    }

    if (!result.paid) {
      return res.status(402).json({
        success: false,
        paid: false,
        message: "Paystack has not confirmed the expected payment. Do not treat this booking as paid."
      });
    }

    res.setHeader("Cache-Control", "no-store");

    res.json({
      success: true,
      paid: true,
      bookingReference: result.bookingReference,
      message: "Payment verified successfully by Paystack."
    });
  } catch (error) {
    console.error("Paystack verification error:", error);

    res.status(502).json({
      success: false,
      error: clean(error.message || "Unable to verify payment.", 300)
    });
  }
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
  console.log(`Private receipt directory: ${RECEIPTS_DIR}`);
  console.log(`Resend email: ${RESEND_API_KEY ? "configured" : "not configured"}`);
  console.log(`Paystack: ${PAYSTACK_SECRET_KEY ? "configured" : "not configured"}`);
});
