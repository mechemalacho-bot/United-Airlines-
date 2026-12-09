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
