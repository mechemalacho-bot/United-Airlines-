
require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

// Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "SkyNexa Air",
    message: "Flight booking server is running"
  });
});

// Flight search
app.post("/api/flights/search", async (req, res) => {
  try {
    const token = process.env.DUFFEL_ACCESS_TOKEN;

    if (!token) {
      return res.status(503).json({
        error: "Flight search is not configured yet."
      });
    }

    const {
      origin,
      destination,
      departureDate,
      returnDate,
      passengers = 1,
      cabinClass = "economy",
      tripType = "one_way"
    } = req.body;

    const validAirport = /^[A-Z]{3}$/;

    if (
      !validAirport.test(String(origin || "").toUpperCase()) ||
      !validAirport.test(String(destination || "").toUpperCase())
    ) {
      return res.status(400).json({
        error: "Enter valid three-letter airport codes."
      });
    }

    if (origin.toUpperCase() === destination.toUpperCase()) {
      return res.status(400).json({
        error: "Departure and destination airports must differ."
      });
    }

    if (!departureDate || !/^\d{4}-\d{2}-\d{2}$/.test(departureDate)) {
      return res.status(400).json({
        error: "Enter a valid departure date."
      });
    }

    if (
      tripType === "round_trip" &&
      (!returnDate || !/^\d{4}-\d{2}-\d{2}$/.test(returnDate))
    ) {
      return res.status(400).json({
        error: "Enter a valid return date."
      });
    }

    const passengerCount = Number(passengers);

    if (
      !Number.isInteger(passengerCount) ||
      passengerCount < 1 ||
      passengerCount > 9
    ) {
      return res.status(400).json({
        error: "Passenger count must be between 1 and 9."
      });
    }

    const allowedCabins = [
      "economy",
      "premium_economy",
      "business",
      "first"
    ];

    if (!allowedCabins.includes(cabinClass)) {
      return res.status(400).json({
        error: "Invalid cabin class."
      });
    }

    const slices = [
      {
        origin: origin.toUpperCase(),
        destination: destination.toUpperCase(),
        departure_date: departureDate
      }
    ];

    if (tripType === "round_trip") {
      slices.push({
        origin: destination.toUpperCase(),
        destination: origin.toUpperCase(),
        departure_date: returnDate
      });
    }

    const passengerList = Array.from(
      { length: passengerCount },
      () => ({ type: "adult" })
    );

    const response = await fetch(
      "https://api.duffel.com/air/offer_requests?return_offers=true",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Duffel-Version": "v2"
        },
        body: JSON.stringify({
          data: {
            slices,
            passengers: passengerList,
            cabin_class: cabinClass
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      console.error("Duffel error:", result);

      return res.status(502).json({
        error: "Flight provider could not complete the search."
      });
    }

    return res.json(result);

  } catch (error) {
    console.error("Flight search error:", error);

    return res.status(500).json({
      error: "Unable to search flights."
    });
  }
});

// Initialize Paystack test payment
app.post("/api/payments/initialize", async (req, res) => {
  try {
    const secretKey = process.env.PAYSTACK_SECRET_KEY;

    if (!secretKey) {
      return res.status(503).json({
        error: "Payment service is not configured."
      });
    }

    if (!secretKey.startsWith("sk_test_")) {
      return res.status(403).json({
        error: "Live payments are disabled until booking fulfilment is ready."
      });
    }

    const { email, amount, bookingReference } = req.body;

    if (
      !email ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return res.status(400).json({
        error: "Enter a valid email address."
      });
    }

    const amountInNaira = Number(amount);

    if (
      !Number.isFinite(amountInNaira) ||
      amountInNaira < 100 ||
      amountInNaira > 10000000
    ) {
      return res.status(400).json({
        error: "Invalid payment amount."
      });
    }

    const reference =
      "SKYNEXA_" +
      Date.now() +
      "_" +
      crypto.randomBytes(5).toString("hex");

    const response = await fetch(
      "https://api.paystack.co/transaction/initialize",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          email,
          amount: Math.round(amountInNaira * 100),
          currency: "NGN",
          reference,
          metadata: {
            booking_reference: String(
              bookingReference || "TEST_BOOKING"
            ),
            platform: "SkyNexa Air",
            payment_mode: "test"
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok || !result.status) {
      console.error("Paystack error:", result);

      return res.status(502).json({
        error: "Paystack could not initialize payment."
      });
    }

    return res.json({
      status: true,
      authorization_url: result.data.authorization_url,
      reference: result.data.reference
    });

  } catch (error) {
    console.error("Payment initialization error:", error);

    return res.status(500).json({
      error: "Unable to initialize payment."
    });
  }
});

// Verify Paystack transaction
app.get("/api/payments/verify/:reference", async (req, res) => {
  try {
    const secretKey = process.env.PAYSTACK_SECRET_KEY;

    if (!secretKey || !secretKey.startsWith("sk_test_")) {
      return res.status(403).json({
        error: "Verification is restricted to test mode."
      });
    }

    const reference = req.params.reference;

    if (!/^SKYNEXA_[A-Za-z0-9_]+$/.test(reference)) {
      return res.status(400).json({
        error: "Invalid payment reference."
      });
    }

    const response = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          Accept: "application/json"
        }
      }
    );

    const result = await response.json();

    if (!response.ok || !result.status) {
      return res.status(400).json({
        error: "Unable to verify transaction."
      });
    }

    return res.json({
      status: true,
      reference: result.data.reference,
      payment_status: result.data.status,
      amount: result.data.amount,
      currency: result.data.currency,
      message:
        result.data.status === "success"
          ? "Test payment verified. This is not a flight ticket."
          : "Payment has not been confirmed."
    });

  } catch (error) {
    console.error("Verification error:", error);

    return res.status(500).json({
      error: "Payment verification failed."
    });
  }
});

// Paystack webhook
app.post("/api/payments/webhook", (req, res) => {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  const signature = req.headers["x-paystack-signature"];

  if (!secretKey || !signature) {
    return res.sendStatus(401);
  }

  const expectedSignature = crypto
    .createHmac("sha512", secretKey)
    .update(JSON.stringify(req.body))
    .digest("hex");

  const received = Buffer.from(signature, "utf8");
  const expected = Buffer.from(expectedSignature, "utf8");

  if (
    received.length !== expected.length ||
    !crypto.timingSafeEqual(received, expected)
  ) {
    return res.sendStatus(401);
  }

  console.log("Verified Paystack webhook:", req.body.event);

  return res.sendStatus(200);
});

// Booking lookup placeholder
app.get("/api/bookings/:reference", (req, res) => {
  return res.status(503).json({
    error: "Booking records are not enabled yet."
  });
});

// Website fallback
app.get("*", (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

app.listen(PORT, () => {
  console.log(`SkyNexa Air running on port ${PORT}`);
});
