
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
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const PAYSTACK_API = "https://api.paystack.co";

const CABIN_CLASSES = [
  "economy",
  "premium_economy",
  "business",
  "first_class"
];

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "skynexa-data.json");
const RECEIPTS_DIR = path.join(DATA_DIR, "payment-receipts");

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

app.set("trust proxy", 1);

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

// --------------------------------------------------
// GENERAL HELPERS
// --------------------------------------------------

function clean(value, max = 300) {
  return String(value ?? "").trim().slice(0, max);
}

function escapeEmailHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function formatMoney(amount, currency) {
  const safeCurrency = CURRENCY_SYMBOLS[currency] ? currency : "NGN";

  return new Intl.NumberFormat("en", {
    style: "currency",
    currency: safeCurrency
  }).format(Number(amount) || 0);
}

function normalizeCabin(value) {
  const cabin = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  return CABIN_CLASSES.includes(cabin) ? cabin : null;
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

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));
}

function validDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00`));
}

// --------------------------------------------------
// RESEND EMAIL NOTIFICATIONS
// --------------------------------------------------

async function sendSkyNexaEmail({ to, subject, html }) {
  if (!RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is missing from Render.");
  }

  if (!to || !validEmail(to)) {
    throw new Error("A valid recipient email address is required.");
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
  const details = booking.paymentDetails || {};
  const payment = booking.payment || {};

  const bankName = details.bankName || "See payment instructions";
  const accountName = details.accountName || "";
  const accountNumber = details.accountNumber || "";
  const amount = details.amount || booking.fare?.amount || payment.amount || 0;
  const currency = details.currency || booking.fare?.currency || "NGN";
  const instructions =
    details.instructions ||
    payment.instructions ||
    "Use your booking reference as the payment description.";

  return `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033">
      <div style="background:#071b35;padding:25px;color:white">
        <h1 style="margin:0">SkyNexa Air</h1>
        <p>Payment instructions for your booking</p>
      </div>
      <div style="padding:24px">
        <h2>Payment details</h2>
        <p>Hello ${escapeEmailHtml(booking.customer?.name)},</p>
        <p>Your booking reference is
          <strong>${escapeEmailHtml(booking.reference)}</strong>.
        </p>
        <div style="background:#f2f5f9;padding:18px;border-radius:10px">
          <p><strong>Bank:</strong> ${escapeEmailHtml(bankName)}</p>
          <p><strong>Account name:</strong> ${escapeEmailHtml(accountName)}</p>
          <p><strong>Account number:</strong> ${escapeEmailHtml(accountNumber)}</p>
          <p><strong>Amount:</strong> ${escapeEmailHtml(formatMoney(amount, currency))}</p>
          <p><strong>Instructions:</strong> ${escapeEmailHtml(instructions)}</p>
        </div>
        <p>Payment does not itself confirm or issue an airline ticket. Your flight must be successfully booked and ticketed.</p>
        <p>Thank you for choosing SkyNexa Air.</p>
      </div>
    </div>
  `;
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
  const filename = typeof receipt === "string"
    ? receipt
    : receipt?.filename;

  if (!filename) return;

  if (!/^[a-zA-Z0-9-]+\.(jpg|png|webp)$/.test(filename)) {
    return;
  }

  const filepath = path.join(RECEIPTS_DIR, filename);

  try {
    if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
  } catch (error) {
    console.error("Receipt cleanup error:", error);
  }
}

// --------------------------------------------------
// ADMIN SECURITY AND BOOKING LOOKUP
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
// PAYSTACK WEBHOOK
// Must be registered before express.json().
// --------------------------------------------------

async function verifyAndRecordPaystackPayment(reference) {
  const paymentReference = clean(reference, 120);

  if (!paymentReference) {
    throw new Error("Payment reference is required.");
  }

  const transaction = await paystackRequest(
    `/transaction/verify/${encodeURIComponent(paymentReference)}`,
    { method: "GET" }
  );

  if (transaction.status !== "success") {
    return {
      success: false,
      paid: false,
      message: "Payment has not been completed."
    };
  }

  if (transaction.currency !== "NGN") {
    throw new Error("Payment currency does not match.");
  }

  const data = readData();

  const booking = (data.bookings || []).find(item =>
    item.payment?.reference === paymentReference
  );

  if (!booking) {
    throw new Error("No booking was found for this payment reference.");
  }

  const expectedAmount = Number(
    booking.payment?.amount || booking.fare?.amount || 0
  );

  const paidAmount = Number(transaction.amount) / 100;

  if (
    !Number.isFinite(expectedAmount) ||
    expectedAmount <= 0 ||
    Math.round(paidAmount * 100) !== Math.round(expectedAmount * 100)
  ) {
    throw new Error("The payment amount does not match the booking fare.");
  }

  if (
    transaction.customer?.email &&
    String(transaction.customer.email).toLowerCase() !==
      String(booking.customer?.email || "").toLowerCase()
  ) {
    throw new Error("The payment email does not match the booking email.");
  }

  // Avoid processing an already verified transaction again.
  if (
    booking.payment?.status === "paid" &&
    booking.payment?.transactionId === transaction.id
  ) {
    return {
      success: true,
      paid: true,
      reference: paymentReference,
      bookingReference: booking.reference,
      amount: paidAmount,
      currency: transaction.currency,
      message: "Payment was already verified."
    };
  }

  booking.payment = booking.payment || {};
  booking.payment.status = "paid";
  booking.paymentStatus = "paid";
  booking.payment.provider = "Paystack";
  booking.payment.paidAt =
    transaction.paid_at || new Date().toISOString();
  booking.payment.transactionId = transaction.id;
  booking.payment.channel = transaction.channel || "";
  booking.payment.currency = transaction.currency;
  booking.payment.amount = paidAmount;
  booking.updatedAt = new Date().toISOString();

  writeData(data);

  return {
    success: true,
    paid: true,
    reference: paymentReference,
    bookingReference: booking.reference,
    amount: paidAmount,
    currency: transaction.currency,
    message: "Payment successfully verified."
  };
}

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
// HEALTH CHECK
// --------------------------------------------------

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "SkyNexa Air",
    bookingSystem: DUFFEL_ACCESS_TOKEN
      ? "Supplier flight search and booking requests"
      : "Manual booking requests and payment instructions",
    paystack: PAYSTACK_SECRET_KEY ? "configured" : "not configured",
    receiptUploads: "enabled",
    messaging: "enabled",
    emailNotifications: RESEND_API_KEY ? "configured" : "not configured"
  });
});

// --------------------------------------------------
// EMAIL TEST
// --------------------------------------------------

app.post("/api/admin/test-email", requireAdmin, async (req, res) => {
  try {
    const recipient = clean(req.body.email, 200);

    if (!validEmail(recipient)) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid email address."
      });
    }

    const result = await sendSkyNexaEmail({
      to: recipient,
      subject: "SkyNexa Air email test",
      html: `
        <div style="font-family:Arial,sans-serif;line-height:1.6">
          <h2>SkyNexa Air</h2>
          <p>This is a test email from your SkyNexa Air booking system.</p>
          <p>If you received this message, email notifications are working.</p>
        </div>
      `
    });

    res.json({
      success: true,
      message: "Test email request sent.",
      result
    });
  } catch (error) {
    console.error("Test email error:", error.message);
    res.status(500).json({
      success: false,
      error: "Unable to send the test email."
    });
  }
});

// --------------------------------------------------
// CURRENCY ENDPOINTS
// --------------------------------------------------

app.get("/api/currency/supported", (req, res) => {
  res.json({
    success: true,
    currencies: CURRENCIES,
    currencyCodes: Object.keys(CURRENCY_SYMBOLS),
    symbols: CURRENCY_SYMBOLS
  });
});

app.get("/api/currency/location", async (req, res) => {
  try {
    const response = await fetch("https://ipapi.co/json/", {
      headers: { Accept: "application/json" }
    });

    if (!response.ok) {
      throw new Error("Location service unavailable.");
    }

    const location = await response.json();
    const countryCode = String(location.country_code || "NG").toUpperCase();
    const currency = CURRENCIES[countryCode] || "NGN";

    res.json({
      success: true,
      country: location.country_name || "",
      countryCode,
      currency
    });
  } catch (error) {
    res.json({
      success: true,
      country: "",
      countryCode: "NG",
      currency: "NGN"
    });
  }
});

app.get("/api/currency/convert", async (req, res) => {
  try {
    const amount = Number(req.query.amount);
    const from = String(req.query.from || "NGN").toUpperCase();
    const to = String(req.query.to || "NGN").toUpperCase();

    if (!Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid amount."
      });
    }

    if (!CURRENCY_SYMBOLS[from] || !CURRENCY_SYMBOLS[to]) {
      return res.status(400).json({
        success: false,
        error: "Unsupported currency."
      });
    }

    if (from === to) {
      return res.json({
        success: true,
        amount,
        from,
        to,
        convertedAmount: amount,
        rate: 1
      });
    }

    const response = await fetch(
      `https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`
    );

    if (!response.ok) {
      throw new Error("Exchange-rate service unavailable.");
    }

    const exchange = await response.json();
    const rate = Number(exchange.rates?.[to]);

    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error("Exchange rate unavailable.");
    }

    res.json({
      success: true,
      amount,
      from,
      to,
      convertedAmount: Number((amount * rate).toFixed(2)),
      rate,
      updatedAt: exchange.time_last_update_utc || null
    });
  } catch (error) {
    console.error("Currency conversion error:", error.message);
    res.status(502).json({
      success: false,
      error: "Currency conversion is temporarily unavailable."
    });
  }
});

// --------------------------------------------------
// PUBLIC FLIGHT LISTINGS
// --------------------------------------------------

app.get("/api/flights", (req, res) => {
  const data = readData();
  const flights = (data.flights || []).filter(flight =>
    flight.active !== false
  );

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    flights
  });
});

app.get("/api/flights/listings", (req, res) => {
  const data = readData();
  const flights = (data.flights || []).filter(flight =>
    flight.active !== false
  );

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    flights
  });
});

// --------------------------------------------------
// CUSTOMER BOOKING SUBMISSION
// --------------------------------------------------

app.post("/api/bookings", async (req, res) => {
  try {
    const {
      flightId,
      name,
      contactName,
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
      tripType = "one-way",
      cabin = "economy",
      passengerDetails = [],
      passengerNames = ""
    } = req.body || {};

    const customerName = clean(name || contactName, 120);
    const customerEmail = clean(email, 200).toLowerCase();
    const customerPhone = clean(phone, 50);
    const passengerCount = Number(passengers);

    const submittedPassengerDetails = Array.isArray(passengerDetails)
      ? passengerDetails
      : String(passengerNames || "")
          .split(/[\r\n,]+/)
          .map(value => clean(value, 120))
          .filter(Boolean)
          .map(value => ({ name: value }));

    const originCode = clean(origin, 10).toUpperCase();
    const destinationCode = clean(destination, 10).toUpperCase();

    if (!customerName || !customerEmail || !customerPhone) {
      return res.status(400).json({
        success: false,
        error: "Enter the passenger contact name, email address and phone number."
      });
    }

    if (!validEmail(customerEmail)) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid email address."
      });
    }

    if (
      !Number.isInteger(passengerCount) ||
      passengerCount < 1 ||
      passengerCount > 9
    ) {
      return res.status(400).json({
        success: false,
        error: "Passenger count must be between 1 and 9."
      });
    }

    if (
      !/^[A-Z]{3}$/.test(originCode) ||
      !/^[A-Z]{3}$/.test(destinationCode) ||
      originCode === destinationCode
    ) {
      return res.status(400).json({
        success: false,
        error: "Enter valid, different three-letter airport codes."
      });
    }

    if (!validDate(departureDate)) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid departure date."
      });
    }

    if (tripType !== "one-way" && tripType !== "round-trip") {
      return res.status(400).json({
        success: false,
        error: "Select a valid trip type."
      });
    }

    if (tripType === "round-trip") {
      if (!validDate(returnDate) || returnDate < departureDate) {
        return res.status(400).json({
          success: false,
          error: "Enter a valid return date that is on or after departure."
        });
      }
    }

    const cabinClass = normalizeCabin(cabin);

    if (!cabinClass) {
      return res.status(400).json({
        success: false,
        error: "Select a valid cabin class."
      });
    }

    const data = readData();
    const selectedFlight = flightId
      ? (data.flights || []).find(item => item.id === flightId)
      : null;

    if (flightId && !selectedFlight) {
      return res.status(404).json({
        success: false,
        error: "The selected flight listing could not be found."
      });
    }

    const reference =
      "SNX-" + crypto.randomBytes(5).toString("hex").toUpperCase();

    const bookingId = crypto.randomUUID();
    const now = new Date().toISOString();

    const booking = {
      id: bookingId,
      reference,
      createdAt: now,
      updatedAt: now,
      status: "pending",
      paymentStatus: "unpaid",
      customer: {
        name: customerName,
        email: customerEmail,
        phone: customerPhone
      },
      itinerary: {
        flightId: flightId || null,
        origin: originCode,
        destination: destinationCode,
        originCity: clean(originCity, 100),
        destinationCity: clean(destinationCity, 100),
        departureDate,
        returnDate: tripType === "round-trip" ? returnDate : "",
        tripType,
        cabin: cabinClass
      },
      passengers: passengerCount,
      passengerDetails: submittedPassengerDetails
        .slice(0, 9)
        .map((person, index) => ({
          name: clean(
            typeof person === "string" ? person : person?.name,
            120
          ),
          type: clean(
            typeof person === "object" ? person?.type : "adult",
            20
          ) || "adult",
          number: index + 1
        })),
      notes: clean(notes, 2000),
      messages: [],
      payment: {
        status: "unpaid",
        amount: null,
        currency: "NGN",
        reference: null
      },
      paymentDetails: null,
      fare: null,
      selectedFlight: selectedFlight || null
    };

    data.bookings.push(booking);
    writeData(data);

    try {
      await sendSkyNexaEmail({
        to: customerEmail,
        subject: `SkyNexa Air booking request received — ${reference}`,
        html: `
          <div style="font-family:Arial,sans-serif;line-height:1.6">
            <h2>SkyNexa Air</h2>
            <p>Hello ${escapeEmailHtml(customerName)},</p>
            <p>We have received your flight booking request.</p>
            <p><strong>Booking reference:</strong> ${escapeEmailHtml(reference)}</p>
            <p><strong>Route:</strong> ${escapeEmailHtml(originCode)} to ${escapeEmailHtml(destinationCode)}</p>
            <p><strong>Departure:</strong> ${escapeEmailHtml(departureDate)}</p>
            <p>Our team will review your request and contact you with the fare and payment instructions.</p>
            <p>Please do not make a payment until you receive official payment instructions for this booking.</p>
          </div>
        `
      });
    } catch (emailError) {
      console.error("Booking confirmation email error:", emailError.message);
    }

    res.status(201).json({
      success: true,
      message: "Your booking request has been received.",
      reference,
      booking
    });
  } catch (error) {
    console.error("Booking submission error:", error.message);
    res.status(500).json({
      success: false,
      error: "Unable to submit your booking request. Please try again."
    });
  }
});

// --------------------------------------------------
// CUSTOMER BOOKING LOOKUP
// --------------------------------------------------

app.get("/api/bookings/:reference", (req, res) => {
  const reference = clean(req.params.reference, 80).toUpperCase();
  const data = readData();

  const booking = data.bookings.find(item =>
    String(item.reference || "").toUpperCase() === reference
  );

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking request not found."
    });
  }

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    booking
  });
});

// --------------------------------------------------
// CUSTOMER MESSAGES
// --------------------------------------------------

app.get("/api/bookings/:reference/messages", (req, res) => {
  const reference = clean(req.params.reference, 80).toUpperCase();
  const email = clean(req.query.email, 200).toLowerCase();

  if (!email) {
    return res.status(400).json({
      success: false,
      error: "Email address is required."
    });
  }

  const { booking } = findCustomerBooking(reference, email);

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking request not found for this email address."
    });
  }

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    messages: Array.isArray(booking.messages) ? booking.messages : []
  });
});

app.post("/api/bookings/:reference/messages", (req, res) => {
  const reference = clean(req.params.reference, 80).toUpperCase();
  const email = clean(req.body.email, 200).toLowerCase();
  const message = clean(req.body.message, 3000);

  if (!validEmail(email) || !message) {
    return res.status(400).json({
      success: false,
      error: "A valid email address and message are required."
    });
  }

  const { data, booking } = findCustomerBooking(reference, email);

  if (!booking) {
    return res.status(404).json({
      success: false,
      error: "Booking request not found for this email address."
    });
  }

  booking.messages = Array.isArray(booking.messages)
    ? booking.messages
    : [];

  const newMessage = {
    id: crypto.randomUUID(),
    sender: "customer",
    message,
    createdAt: new Date().toISOString()
  };

  booking.messages.push(newMessage);
  booking.updatedAt = new Date().toISOString();

  writeData(data);

  res.status(201).json({
    success: true,
    message: "Your message has been sent.",
    item: newMessage
  });
});

// --------------------------------------------------
// CUSTOMER PAYMENT REQUEST
// --------------------------------------------------

app.post("/api/bookings/:reference/payment-request", (req, res) => {
  try {
    const reference = clean(req.params.reference, 80).toUpperCase();
    const email = clean(req.body.email, 200).toLowerCase();

    if (!validEmail(email)) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid email address."
      });
    }

    const { data, booking } = findCustomerBooking(reference, email);

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking request not found."
      });
    }

    if (!booking.fare || !Number(booking.fare.amount)) {
      return res.status(400).json({
        success: false,
        error: "Your fare has not been confirmed yet. Please wait for our team."
      });
    }

    booking.paymentRequest = {
      requestedAt: new Date().toISOString(),
      status: "requested"
    };

    booking.updatedAt = new Date().toISOString();
    writeData(data);

    res.json({
      success: true,
      message: "Your payment request has been recorded.",
      payment: booking.payment,
      fare: booking.fare
    });
  } catch (error) {
    console.error("Payment request error:", error.message);
    res.status(500).json({
      success: false,
      error: "Unable to submit your payment request."
    });
  }
});

// --------------------------------------------------
// CUSTOMER PAYMENT RECEIPT UPLOAD
// --------------------------------------------------

app.post("/api/bookings/:reference/payment-proof", (req, res) => {
  try {
    const reference = clean(req.params.reference, 80).toUpperCase();
    const email = clean(req.body.email, 200).toLowerCase();
    const receiptData = req.body.receipt ||
      req.body.receiptData ||
      req.body.image;

    if (!validEmail(email) || !receiptData) {
      return res.status(400).json({
        success: false,
        error: "A valid email address and payment receipt are required."
      });
    }

    const { data, booking } = findCustomerBooking(reference, email);

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking request not found."
      });
    }

    const savedReceipt = saveReceipt(receiptData, booking.id);

    if (booking.payment?.receiptFile) {
      deleteReceiptFile(booking.payment.receiptFile);
    }

    booking.payment = booking.payment || {};
    booking.payment.receiptFile = savedReceipt.filename;
    booking.payment.receiptUploadedAt = savedReceipt.submittedAt;
    booking.payment.receiptStatus = "pending_review";
    booking.payment.status = booking.payment.status || "unpaid";
    booking.paymentStatus = booking.paymentStatus || "unpaid";
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.status(201).json({
      success: true,
      message: "Your payment receipt has been submitted for review.",
      receiptStatus: "pending_review"
    });
  } catch (error) {
    console.error("Payment receipt upload error:", error.message);
    res.status(400).json({
      success: false,
      error: error.message || "Unable to upload your receipt."
    });
  }
});

// --------------------------------------------------
// ADMIN FLIGHT MANAGEMENT
// --------------------------------------------------

app.get("/api/admin/flights", requireAdmin, (req, res) => {
  const data = readData();

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    flights: data.flights || []
  });
});

app.post("/api/admin/flights", requireAdmin, (req, res) => {
  try {
    const data = readData();
    const body = req.body || {};

    const flight = {
      id: crypto.randomUUID(),
      airline: clean(body.airline, 120),
      flightNumber: clean(body.flightNumber, 40),
      origin: clean(body.origin, 10).toUpperCase(),
      destination: clean(body.destination, 10).toUpperCase(),
      originCity: clean(body.originCity, 100),
      destinationCity: clean(body.destinationCity, 100),
      departureDate: clean(body.departureDate, 30),
      departureTime: clean(body.departureTime, 20),
      arrivalTime: clean(body.arrivalTime, 20),
      cabin: clean(body.cabin || "economy", 40),
      price: Number(body.price || 0),
      currency: clean(body.currency || "NGN", 10).toUpperCase(),
      stops: clean(body.stops || "Non-stop", 50),
      active: body.active !== false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    if (
      !flight.airline ||
      !/^[A-Z]{3}$/.test(flight.origin) ||
      !/^[A-Z]{3}$/.test(flight.destination) ||
      flight.origin === flight.destination ||
      !Number.isFinite(flight.price) ||
      flight.price < 0 ||
      !CURRENCY_SYMBOLS[flight.currency]
    ) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid airline, airport codes, price and currency."
      });
    }

    data.flights = data.flights || [];
    data.flights.push(flight);
    writeData(data);

    res.status(201).json({
      success: true,
      message: "Flight listing created.",
      flight
    });
  } catch (error) {
    console.error("Create flight error:", error.message);
    res.status(500).json({
      success: false,
      error: "Unable to create flight listing."
    });
  }
});

app.put("/api/admin/flights/:id", requireAdmin, (req, res) => {
  try {
    const data = readData();
    const flight = (data.flights || []).find(
      item => item.id === req.params.id
    );

    if (!flight) {
      return res.status(404).json({
        success: false,
        error: "Flight listing not found."
      });
    }

    const body = req.body || {};

    const editableFields = [
      "airline",
      "flightNumber",
      "originCity",
      "destinationCity",
      "departureDate",
      "departureTime",
      "arrivalTime",
      "cabin",
      "stops"
    ];

    editableFields.forEach(field => {
      if (body[field] !== undefined) {
        flight[field] = clean(body[field], 120);
      }
    });

    if (body.origin !== undefined) {
      flight.origin = clean(body.origin, 10).toUpperCase();
    }

    if (body.destination !== undefined) {
      flight.destination = clean(body.destination, 10).toUpperCase();
    }

    if (body.price !== undefined) {
      const price = Number(body.price);

      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({
          success: false,
          error: "Enter a valid flight price."
        });
      }

      flight.price = price;
    }

    if (body.currency !== undefined) {
      const currency = clean(body.currency, 10).toUpperCase();

      if (!CURRENCY_SYMBOLS[currency]) {
        return res.status(400).json({
          success: false,
          error: "Unsupported currency."
        });
      }

      flight.currency = currency;
    }

    if (body.active !== undefined) {
      flight.active = body.active === true;
    }

    if (
      !/^[A-Z]{3}$/.test(flight.origin) ||
      !/^[A-Z]{3}$/.test(flight.destination) ||
      flight.origin === flight.destination
    ) {
      return res.status(400).json({
        success: false,
        error: "Enter valid, different airport codes."
      });
    }

    flight.updatedAt = new Date().toISOString();
    writeData(data);

    res.json({
      success: true,
      message: "Flight listing updated.",
      flight
    });
  } catch (error) {
    console.error("Update flight error:", error.message);
    res.status(500).json({
      success: false,
      error: "Unable to update flight listing."
    });
  }
});

app.delete("/api/admin/flights/:id", requireAdmin, (req, res) => {
  const data = readData();
  const index = (data.flights || []).findIndex(
    item => item.id === req.params.id
  );

  if (index === -1) {
    return res.status(404).json({
      success: false,
      error: "Flight listing not found."
    });
  }

  data.flights.splice(index, 1);
  writeData(data);

  res.json({
    success: true,
    message: "Flight listing deleted."
  });
});

// --------------------------------------------------
// ADMIN BOOKING MANAGEMENT
// --------------------------------------------------

app.get("/api/admin/bookings", requireAdmin, (req, res) => {
  const data = readData();

  const bookings = (data.bookings || []).slice().sort(
    (a, b) =>
      new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    bookings
  });
});

app.get("/api/admin/bookings/:id/messages", requireAdmin, (req, res) => {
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

  res.setHeader("Cache-Control", "no-store");

  res.json({
    success: true,
    messages: Array.isArray(booking.messages)
      ? booking.messages
      : []
  });
});

app.post("/api/admin/bookings/:id/messages", requireAdmin, async (req, res) => {
  try {
    const message = clean(req.body.message, 3000);

    if (!message) {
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
        error: "Booking request not found."
      });
    }

    booking.messages = Array.isArray(booking.messages)
      ? booking.messages
      : [];

    const newMessage = {
      id: crypto.randomUUID(),
      sender: "admin",
      message,
      createdAt: new Date().toISOString()
    };

    booking.messages.push(newMessage);
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    try {
      await sendSkyNexaEmail({
        to: booking.customer?.email,
        subject: `New message about your SkyNexa Air booking ${booking.reference}`,
        html: `
          <div style="font-family:Arial,sans-serif;line-height:1.6">
            <h2>SkyNexa Air</h2>
            <p>Hello ${escapeEmailHtml(booking.customer?.name)},</p>
            <p>Our booking team has sent you a message about your booking.</p>
            <p>${escapeEmailHtml(message).replace(/\n/g, "<br>")}</p>
            <p><strong>Booking reference:</strong> ${escapeEmailHtml(booking.reference)}</p>
          </div>
        `
      });
    } catch (emailError) {
      console.error("Admin message email error:", emailError.message);
    }

    res.status(201).json({
      success: true,
      message: "Message sent.",
      item: newMessage
    });
  } catch (error) {
    console.error("Admin message error:", error.message);
    res.status(500).json({
      success: false,
      error: "Unable to send message."
    });
  }
});

// --------------------------------------------------
// ADMIN RECEIPT VIEWING
// --------------------------------------------------

app.get(
  "/api/admin/bookings/:id/payment-receipt",
  requireAdmin,
  (req, res) => {
    const data = readData();
    const booking = data.bookings.find(
      item => item.id === req.params.id
    );

    if (!booking || !booking.payment?.receiptFile) {
      return res.status(404).json({
        success: false,
        error: "Payment receipt not found."
      });
    }

    const filename = path.basename(booking.payment.receiptFile);

    if (filename !== booking.payment.receiptFile) {
      return res.status(400).json({
        success: false,
        error: "Invalid receipt file."
      });
    }

    const receiptPath = path.join(RECEIPTS_DIR, filename);

    if (!fs.existsSync(receiptPath)) {
      return res.status(404).json({
        success: false,
        error: "Receipt file is no longer available."
      });
    }

    res.setHeader("Cache-Control", "no-store");
    res.sendFile(receiptPath);
  }
);

// --------------------------------------------------
// ADMIN FARE CONFIRMATION
// --------------------------------------------------

app.post(
  "/api/admin/bookings/:id/confirm-fare",
  requireAdmin,
  (req, res) => {
    try {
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

      const amount = Number(req.body.amount);
      const currency = clean(req.body.currency || "NGN", 10).toUpperCase();

      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({
          success: false,
          error: "Enter a valid fare amount."
        });
      }

      if (!CURRENCY_SYMBOLS[currency]) {
        return res.status(400).json({
          success: false,
          error: "Unsupported fare currency."
        });
      }

      booking.fare = {
        amount,
        currency,
        confirmed: true,
        confirmedAt: new Date().toISOString()
      };

      booking.payment = booking.payment || {};
      booking.payment.amount = amount;
      booking.payment.currency = currency;
      booking.payment.status = booking.payment.status || "unpaid";
      booking.updatedAt = new Date().toISOString();

      writeData(data);

      res.json({
        success: true,
        message: "Fare confirmed.",
        fare: booking.fare
      });
    } catch (error) {
      console.error("Fare confirmation error:", error.message);
      res.status(500).json({
        success: false,
        error: "Unable to confirm fare."
      });
    }
  }
);

// --------------------------------------------------
// ADMIN PAYMENT INSTRUCTIONS
// --------------------------------------------------

app.post(
  "/api/admin/bookings/:id/payment-details",
  requireAdmin,
  async (req, res) => {
    try {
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

      const body = req.body || {};
      const suppliedDetails = body.paymentDetails &&
        typeof body.paymentDetails === "object"
        ? body.paymentDetails
        : {};

      const instructions = clean(
        body.instructions || suppliedDetails.instructions,
        3000
      );

      const bankName = clean(
        body.bankName || suppliedDetails.bankName,
        120
      );

      const accountName = clean(
        body.accountName || suppliedDetails.accountName,
        120
      );

      const accountNumber = clean(
        body.accountNumber || suppliedDetails.accountNumber,
        50
      );

      const amount = Number(
        body.amount ||
        suppliedDetails.amount ||
        booking.fare?.amount ||
        booking.payment?.amount ||
        0
      );

      const currency = clean(
        body.currency ||
        suppliedDetails.currency ||
        booking.fare?.currency ||
        "NGN",
        10
      ).toUpperCase();

      if (
        !instructions &&
        !bankName &&
        !accountName &&
        !accountNumber
      ) {
        return res.status(400).json({
          success: false,
          error: "Enter payment instructions or bank account details."
        });
      }

      if (!CURRENCY_SYMBOLS[currency]) {
        return res.status(400).json({
          success: false,
          error: "Unsupported payment currency."
        });
      }

      if (!Number.isFinite(amount) || amount < 0) {
        return res.status(400).json({
          success: false,
          error: "Enter a valid payment amount."
        });
      }

      booking.paymentDetails = {
        bankName,
        accountName,
        accountNumber,
        amount,
        currency,
        instructions,
        sentAt: new Date().toISOString()
      };

      booking.payment = booking.payment || {};
      booking.payment.instructions = instructions;
      booking.payment.instructionsSentAt = new Date().toISOString();
      booking.updatedAt = new Date().toISOString();

      writeData(data);

      let emailSent = false;

      try {
        await sendSkyNexaEmail({
          to: booking.customer?.email,
          subject: `SkyNexa Air payment instructions — ${booking.reference}`,
          html: createPaymentEmail(booking)
        });

        emailSent = true;
      } catch (emailError) {
        console.error("Payment instructions email error:", emailError.message);
      }

      res.json({
        success: true,
        message: emailSent
          ? "Payment instructions saved and emailed to the customer."
          : "Payment instructions saved. Email delivery was not confirmed.",
        emailSent,
        paymentDetails: booking.paymentDetails
      });
    } catch (error) {
      console.error("Payment details error:", error.message);
      res.status(500).json({
        success: false,
        error: "Unable to save payment instructions."
      });
    }
  }
);

// --------------------------------------------------
// ADMIN PAYMENT STATUS
// --------------------------------------------------

app.patch(
  "/api/admin/bookings/:id/payment-status",
  requireAdmin,
  (req, res) => {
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

    const allowedStatuses = [
      "unpaid",
      "pending",
      "paid",
      "failed",
      "refunded"
    ];

    const status = clean(req.body.status, 30).toLowerCase();

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: "Invalid payment status."
      });
    }

    booking.payment = booking.payment || {};
    booking.payment.status = status;
    booking.paymentStatus = status;
    booking.payment.updatedAt = new Date().toISOString();

    if (status === "paid") {
      booking.payment.paidAt = new Date().toISOString();
    }

    if (booking.payment.receiptFile) {
      booking.payment.receiptStatus =
        status === "paid" ? "approved" : booking.payment.receiptStatus;
    }

    booking.updatedAt = new Date().toISOString();
    writeData(data);

    res.json({
      success: true,
      message: "Payment status updated.",
      paymentStatus: status
    });
  }
);

// --------------------------------------------------
// ADMIN BOOKING STATUS
// --------------------------------------------------

app.patch(
  "/api/admin/bookings/:id/status",
  requireAdmin,
  (req, res) => {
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

    const allowedStatuses = [
      "pending",
      "reviewing",
      "awaiting_payment",
      "confirmed",
      "ticketed",
      "cancelled",
      "rejected"
    ];

    const status = clean(req.body.status, 30).toLowerCase();

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: "Invalid booking status."
      });
    }

    booking.status = status;
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.json({
      success: true,
      message: "Booking status updated.",
      status
    });
  }
);

// --------------------------------------------------
// DUFFEL FLIGHT SEARCH
// --------------------------------------------------

app.post("/api/flights/search", async (req, res) => {
  try {
    if (!DUFFEL_ACCESS_TOKEN) {
      return res.status(503).json({
        success: false,
        error: "Live supplier flight search is not configured. Please submit a manual booking request."
      });
    }

    const {
      origin,
      destination,
      departureDate,
      returnDate,
      passengers = 1,
      cabin = "economy",
      tripType = "one-way"
    } = req.body || {};

    const originCode = clean(origin, 10).toUpperCase();
    const destinationCode = clean(destination, 10).toUpperCase();
    const passengerCount = Number(passengers);

    if (
      !/^[A-Z]{3}$/.test(originCode) ||
      !/^[A-Z]{3}$/.test(destinationCode) ||
      originCode === destinationCode
    ) {
      return res.status(400).json({
        success: false,
        error: "Enter valid, different three-letter airport codes."
      });
    }

    if (!validDate(departureDate)) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid departure date."
      });
    }

    if (
      !Number.isInteger(passengerCount) ||
      passengerCount < 1 ||
      passengerCount > 9
    ) {
      return res.status(400).json({
        success: false,
        error: "Passenger count must be between 1 and 9."
      });
    }

    const cabinMap = {
      economy: "economy",
      premium_economy: "premium_economy",
      business: "business",
      first_class: "first"
    };

    const cabinClass = cabinMap[normalizeCabin(cabin)];

    if (!cabinClass) {
      return res.status(400).json({
        success: false,
        error: "Select a valid cabin class."
      });
    }

    const slices = [
      {
        origin: originCode,
        destination: destinationCode,
        departure_date: departureDate
      }
    ];

    if (tripType === "round-trip") {
      if (!validDate(returnDate) || returnDate < departureDate) {
        return res.status(400).json({
          success: false,
          error: "Enter a valid return date."
        });
      }

      slices.push({
        origin: destinationCode,
        destination: originCode,
        departure_date: returnDate
      });
    } else if (tripType !== "one-way") {
      return res.status(400).json({
        success: false,
        error: "Select a valid trip type."
      });
    }

    const duffelResponse = await fetch(
      "https://api.duffel.com/air/offer_requests",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${DUFFEL_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Duffel-Version": "v2"
        },
        body: JSON.stringify({
          data: {
            slices,
            passengers: Array.from(
              { length: passengerCount },
              () => ({ type: "adult" })
            ),
            cabin_class: cabinClass,
            return_offers: true
          }
        })
      }
    );

    const duffelData = await duffelResponse.json();

    if (!duffelResponse.ok) {
      console.error(
        "Duffel search error:",
        JSON.stringify(duffelData).slice(0, 1500)
      );

      return res.status(502).json({
        success: false,
        error: "The flight supplier could not complete the search. Please try again."
      });
    }

    res.json({
      success: true,
      offers: duffelData.data?.offers || [],
      offerRequest: duffelData.data || null
    });
  } catch (error) {
    console.error("Duffel search error:", error.message);

    res.status(500).json({
      success: false,
      error: "Unable to search flights at this time."
    });
  }
});

// --------------------------------------------------
// PAYSTACK API HELPER
// --------------------------------------------------

async function paystackRequest(endpoint, options = {}) {
  if (!PAYSTACK_SECRET_KEY) {
    throw new Error("Paystack is not configured.");
  }

  const response = await fetch(
    `${PAYSTACK_API}${endpoint}`,
    {
      ...options,
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(options.headers || {})
      }
    }
  );

  const result = await response.json();

  if (!response.ok || result.status !== true) {
    throw new Error(result.message || "Paystack request failed.");
  }

  return result.data;
}

// --------------------------------------------------
// PAYSTACK INITIALIZE PAYMENT
// --------------------------------------------------

app.post("/api/payments/initialize", async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY) {
      return res.status(503).json({
        success: false,
        error: "Online payment is temporarily unavailable."
      });
    }

    const bookingReference = clean(
      req.body.bookingReference || req.body.reference,
      80
    ).toUpperCase();

    const email = clean(req.body.email, 200).toLowerCase();

    if (!bookingReference || !validEmail(email)) {
      return res.status(400).json({
        success: false,
        error: "Booking reference and valid email address are required."
      });
    }

    const { data, booking } = findCustomerBooking(
      bookingReference,
      email
    );

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking request not found."
      });
    }

    if (!booking.fare || !booking.fare.confirmed) {
      return res.status(400).json({
        success: false,
        error: "Your fare must be confirmed before payment."
      });
    }

    if (booking.payment?.status === "paid") {
      return res.status(409).json({
        success: false,
        error: "This booking has already been paid."
      });
    }

    const amount = Number(
      booking.fare.amount || booking.payment?.amount
    );

    const currency = String(
      booking.fare.currency || booking.payment?.currency || "NGN"
    ).toUpperCase();

    if (
      !Number.isFinite(amount) ||
      amount <= 0 ||
      currency !== "NGN"
    ) {
      return res.status(400).json({
        success: false,
        error: "The confirmed fare is not eligible for online payment. Paystack checkout currently supports NGN fares only."
      });
    }

    const paymentReference =
      "SNX-" + crypto.randomBytes(12).toString("hex").toUpperCase();

    if (!PUBLIC_BASE_URL) {
      return res.status(503).json({
        success: false,
        error: "The public website URL is not configured in Render."
      });
    }

    const paymentData = await paystackRequest(
      "/transaction/initialize",
      {
        method: "POST",
        body: JSON.stringify({
          email: booking.customer.email,
          amount: Math.round(amount * 100),
          currency: "NGN",
          reference: paymentReference,
          callback_url: `${PUBLIC_BASE_URL}/?paystack=return`,
          metadata: {
            booking_id: booking.id,
            booking_reference: booking.reference,
            customer_name: booking.customer.name
          }
        })
      }
    );

    booking.payment = booking.payment || {};
    booking.payment.reference = paymentReference;
    booking.payment.amount = amount;
    booking.payment.currency = "NGN";
    booking.payment.status = "pending";
    booking.payment.provider = "Paystack";
    booking.payment.initializedAt = new Date().toISOString();
    booking.updatedAt = new Date().toISOString();

    writeData(data);

    res.json({
      success: true,
      authorizationUrl: paymentData.authorization_url,
      accessCode: paymentData.access_code,
      reference: paymentData.reference,
      amount,
      currency: "NGN"
    });
  } catch (error) {
    console.error("Paystack initialization error:", error.message);

    res.status(500).json({
      success: false,
      error: "Unable to initialize payment. Please try again."
    });
  }
});

// --------------------------------------------------
// PAYSTACK VERIFY PAYMENT
// --------------------------------------------------

app.get("/api/payments/verify/:reference", async (req, res) => {
  try {
    const result = await verifyAndRecordPaystackPayment(
      req.params.reference
    );

    if (!result.paid) {
      return res.status(400).json(result);
    }

    res.json(result);
  } catch (error) {
    console.error("Paystack verification error:", error.message);

    res.status(400).json({
      success: false,
      paid: false,
      error: error.message || "Unable to verify payment."
    });
  }
});

// --------------------------------------------------
// STATIC WEBSITE AND SERVER STARTUP
// --------------------------------------------------

const PUBLIC_DIR = path.join(__dirname, "public");

app.use(express.static(PUBLIC_DIR));

app.use((req, res, next) => {
  if (req.method !== "GET") {
    return next();
  }

  if (req.path.startsWith("/api/")) {
    return res.status(404).json({
      success: false,
      error: "API endpoint not found."
    });
  }

  res.sendFile(path.join(PUBLIC_DIR, "index.html"), error => {
    if (error) next(error);
  });
});

app.use((error, req, res, next) => {
  console.error("Server error:", error.message);

  if (res.headersSent) {
    return next(error);
  }

  res.status(500).json({
    success: false,
    error: "An unexpected server error occurred."
  });
});

app.listen(PORT, () => {
  console.log(`SkyNexa Air server running on port ${PORT}`);
});
