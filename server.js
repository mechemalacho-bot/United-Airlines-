
require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 10000;

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || "";
const DUFFEL_ACCESS_TOKEN = process.env.DUFFEL_ACCESS_TOKEN || "";

const MIN_HOUSTON_ISRAEL_FARE_USD = 2640.76;
const RATE_API = "https://open.er-api.com/v6/latest/USD";

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const CURRENCIES = {
  US: "USD",
  NG: "NGN",
  GB: "GBP",
  IL: "ILS",
  CA: "CAD",
  AU: "AUD",
  EU: "EUR",
  FR: "EUR",
  DE: "EUR",
  IT: "EUR",
  ES: "EUR",
  NL: "EUR",
  IE: "EUR",
  GH: "GHS",
  ZA: "ZAR",
  KE: "KES",
  UG: "UGX",
  IN: "INR",
  AE: "AED",
  SA: "SAR",
  CH: "CHF",
  JP: "JPY",
  CN: "CNY",
  BR: "BRL",
  MX: "MXN",
  SG: "SGD",
  NZ: "NZD",
  TR: "TRY"
};

const CURRENCY_SYMBOLS = {
  USD: "$",
  NGN: "₦",
  GBP: "£",
  EUR: "€",
  ILS: "₪",
  CAD: "CA$",
  AUD: "A$",
  GHS: "GH₵",
  ZAR: "R",
  KES: "KSh",
  UGX: "USh",
  INR: "₹",
  AED: "د.إ",
  SAR: "﷼",
  CHF: "CHF",
  JPY: "¥",
  CNY: "¥",
  BRL: "R$",
  MXN: "MX$",
  SGD: "S$",
  NZD: "NZ$",
  TRY: "₺"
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

// Get exchange rates from USD.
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

function getCountryCode(req) {
  return (
    req.headers["cf-ipcountry"] ||
    req.headers["x-vercel-ip-country"] ||
    req.headers["x-country-code"] ||
    "US"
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

// Health check.
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "SkyNexa Air",
    message: "Flight booking server is running"
  });
});

// Automatic country and currency detection.
app.get("/api/currency/location", (req, res) => {
  const country = getCountryCode(req);

  res.json({
    success: true,
    country,
    currency: CURRENCIES[country] || "USD",
    symbol: CURRENCY_SYMBOLS[CURRENCIES[country]] || "$"
  });
});

// Supported currencies.
app.get("/api/currency/supported", (req, res) => {
  const currencies = [
    ...new Set(Object.values(CURRENCIES))
  ];

  res.json({
    success: true,
    currencies
  });
});

// Convert USD into the customer's chosen currency.
app.get("/api/currency/convert", async (req, res) => {
  try {
    const amount = Number(req.query.amount || 1);
    const currency = String(
      req.query.currency || getCustomerCurrency(req)
    ).toUpperCase();

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        error: "Invalid amount."
      });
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

// Flight search.
app.post("/api/flights/search", async (req, res) => {
  try {
    if (!DUFFEL_ACCESS_TOKEN) {
      return res.status(503).json({
        error: "Live flight search is not enabled yet.",
        message: "Duffel API access is required."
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

      // Only enforce the USD minimum when supplier currency is USD.
      let totalUSD = originalTotal;

      if (originalCurrency === "USD") {
        const fare = calculateFare({
          origin,
          destination,
          supplierFareUSD: originalTotal / count,
          passengers: count
        });

        totalUSD = fare.totalUSD;
      }

      const usdRate = rates[originalCurrency];

      if (!usdRate || !exchangeRate) {
        return {
          ...offer,
          currencyConversionAvailable: false
        };
      }

      const normalizedUSD = totalUSD / usdRate;
      const localTotal = normalizedUSD * exchangeRate;

      return {
        ...offer,
        displayCurrency: customerCurrency,
        displayTotal: Number(localTotal.toFixed(2)),
        displayFormatted: formatMoney(localTotal, customerCurrency),
        originalSupplierCurrency: originalCurrency,
        originalSupplierTotal: originalTotal,
        minimumApplied:
          isHoustonToIsrael(origin, destination) &&
          originalCurrency === "USD"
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

// Paystack test checkout.
app.post("/api/payments/initialize", async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY.startsWith("sk_test_")) {
      return res.status(503).json({
        error: "Paystack test secret key is required."
      });
    }

    const {
      email,
      origin,
      destination,
      passengers,
      supplierFareUSD
    } = req.body;

    if (!email || !origin || !destination || supplierFareUSD === undefined) {
      return res.status(400).json({
        error: "Booking and email information are required."
      });
    }

    const fare = calculateFare({
      origin,
      destination,
      supplierFareUSD,
      passengers
    });

    // Paystack NGN checkout.
    const rates = await getExchangeRates();
    const ngnRate = rates.NGN;

    if (!ngnRate) {
      return res.status(503).json({
        error: "NGN exchange rate unavailable."
      });
    }

    const amountNaira = fare.totalUSD * ngnRate;
    const amountKobo = Math.round(amountNaira * 100);

    const reference =
      "SKYNEXA_" + crypto.randomBytes(12).toString("hex");

    const response = await fetch(
      "https://api.paystack.co/transaction/initialize",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          email,
          amount: amountKobo,
          reference,
          currency: "NGN",
          metadata: {
            service: "SkyNexa Air",
            origin: fare.origin,
            destination: fare.destination,
            passengers: fare.passengers,
            fareUSD: fare.totalUSD,
            minimumApplied: fare.minimumApplied,
            exchangeRateUSDToNGN: ngnRate
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok || !result.status) {
      return res.status(400).json({
        error: "Paystack payment initialization failed.",
        details: result
      });
    }

    res.json({
      success: true,
      reference,
      authorization_url: result.data.authorization_url,
      fareUSD: fare.totalUSD,
      paymentCurrency: "NGN",
      paymentAmount: Number(amountNaira.toFixed(2))
    });

  } catch (error) {
    console.error("Payment initialization error:", error);
    res.status(500).json({
      error: "Unable to initialize payment."
    });
  }
});

// Verify Paystack payment.
app.get("/api/payments/verify/:reference", async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY.startsWith("sk_test_")) {
      return res.status(503).json({
        error: "Paystack test key is required."
      });
    }

    const response = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(req.params.reference)}`,
      {
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`
        }
      }
    );

    const result = await response.json();

    if (!response.ok || !result.status) {
      return res.status(400).json({
        success: false,
        error: "Payment verification failed."
      });
    }

    res.json({
      success: true,
      reference: result.data.reference,
      paymentStatus: result.data.status,
      amount: result.data.amount / 100,
      currency: result.data.currency,
      paid: result.data.status === "success"
    });

  } catch (error) {
    console.error("Payment verification error:", error);
    res.status(500).json({
      error: "Unable to verify payment."
    });
  }
});

// Paystack webhook.
app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json" }),
  (req, res) => {
    try {
      if (!PAYSTACK_SECRET_KEY.startsWith("sk_test_")) {
        return res.sendStatus(503);
      }

      const signature = req.headers["x-paystack-signature"];

      const expected = crypto
        .createHmac("sha512", PAYSTACK_SECRET_KEY)
        .update(req.body)
        .digest("hex");

      if (
        typeof signature !== "string" ||
        signature.length !== expected.length ||
        !crypto.timingSafeEqual(
          Buffer.from(signature),
          Buffer.from(expected)
        )
      ) {
        return res.sendStatus(401);
      }

      const event = JSON.parse(req.body.toString("utf8"));

      console.log("Paystack event:", event.event);

      res.sendStatus(200);

    } catch (error) {
      console.error("Webhook error:", error);
      res.sendStatus(400);
    }
  }
);

// Website fallback.
app.get("*", (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`SkyNexa Air running on port ${PORT}`);
});
