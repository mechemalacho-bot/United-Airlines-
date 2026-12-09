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
    const booking = data.bookings.find(item => item.id === req.params.id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: "Booking not found."
      });
    }

    if (!Array.isArray(booking.messages)) {
      booking.messages = [];
    }

    const newMessage = {
      id: crypto.randomUUID(),
      sender: "admin",
      message,
      createdAt: new Date().toISOString(),
      read: false
    };

    booking.messages.push(newMessage);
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
