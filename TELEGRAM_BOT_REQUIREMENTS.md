# Telegram Bot Requirements

Please fill out the 8 sections below so the Telegram bot can be built to reuse your existing API without inventing any endpoints.

---

## 1. EXISTING AUTH

What login endpoints does your API have?

**Example:** `POST /auth/login` with `{ email, password }` returns `{ token, refreshToken, user }`.

**Your answer:**

```

```

---

## 2. EXISTING API ENDPOINTS

List all API endpoints the bot should be able to call.

For each endpoint provide: method, URL, request body/params, response shape.

**Example:**

| Method | URL | Body/Params | Response Shape |
|--------|-----|-------------|------------------|
| GET | `/vms` | `?status=running` | `[{ id, name, status }]` |
| POST | `/vms/deploy` | `{ name, image, region }` | `{ id, name, status }` |
| GET | `/billing/balance` | — | `{ balance, currency }` |

**Your answer:**

```

```

---

## 3. BOT COMMANDS

What should the bot do?

**Example:** `/login`, `/vms`, `/deploy`, `/balance`, `/topup`

**Your answer:**

```

```

---

## 4. PAYMENT GATEWAY

Which payment provider do you use?

**Example:** Razorpay, Stripe, PayPal

Describe the existing payment flow.

**Your answer:**

```

```

---

## 5. TECH STACK

What is your backend built with?

**Example:** Node.js + Fastify, Django, Laravel

**Your answer:**

```

```

---

## 6. SESSION STORAGE

Do you have Redis available?

The bot needs Redis to store user sessions between messages.

**Your answer:**

```

```

---

## 7. TELEGRAM BOT TOKEN

Create a bot via [@BotFather](https://t.me/BotFather) on Telegram and provide the token here.

**Your answer:**

```

```

---

## 8. ENVIRONMENT

Where will the bot be hosted?

**Example:** Same server as API, separate server, Docker

**Your answer:**

```

```

---

## Notes

Add any other relevant details here.

```

```
