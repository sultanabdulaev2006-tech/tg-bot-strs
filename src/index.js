const BANKA_API = "https://api.banka.bot";

const PACKAGES = {
  "100":  { stars: 100,  rub: 100 },
  "500":  { stars: 500,  rub: 450 },
  "1000": { stars: 1000, rub: 800 },
};

function getDB(env) {
  // Поддерживает оба варианта имени привязки D1.
  const db = env.DB || env["БД"];
  if (!db) throw new Error('D1 binding not found. Name it DB or БД.');
  return db;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function telegram(env, method, payload) {
  const token = env.BOT_TOKEN;
  if (!token) throw new Error("BOT_TOKEN is missing");
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    console.error("Telegram API error:", result);
    throw new Error("Telegram API request failed");
  }
  return result.result;
}

async function sendText(env, chatId, text, reply_markup) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    ...(reply_markup ? { reply_markup } : {}),
    disable_web_page_preview: true,
  });
}

function mainKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🎁 Ежедневный бонус +4 ⭐", callback_data: "daily" },
      ],
      [
        { text: "⭐ Купить звёзды", callback_data: "buy_menu" },
        { text: "👥 Рефералы", callback_data: "referrals" },
      ],
      [
        { text: "🔄 Обновить баланс", callback_data: "balance" },
      ],
    ],
  };
}

async function showMain(env, chatId, userId) {
  const db = getDB(env);
  const user = await db.prepare(
    "SELECT balance FROM users WHERE id = ?"
  ).bind(userId).first();

  const balance = user?.balance ?? 0;
  await sendText(
    env,
    chatId,
    `⭐ <b>ТВОЙ БАЛАНС: ${balance}</b>\n\nДобро пожаловать! Выбирай действие в меню ниже.`,
    mainKeyboard()
  );
}

async function registerUser(env, from, startPayload) {
  const db = getDB(env);
  const userId = String(from.id);
  let inviterId = /^\d+$/.test(startPayload || "") ? startPayload : null;
  if (inviterId === userId) inviterId = null;
  if (inviterId) {
    const inviterExists = await db.prepare("SELECT id FROM users WHERE id = ?")
      .bind(inviterId).first();
    if (!inviterExists) inviterId = null;
  }

  const inserted = await db.prepare(`
    INSERT OR IGNORE INTO users (id, username, first_name, balance, referred_by, created_at)
    VALUES (?, ?, ?, 0, ?, datetime('now'))
  `).bind(
    userId,
    from.username || null,
    from.first_name || "",
    inviterId
  ).run();

  // Реферальная награда начисляется только при первой регистрации нового пользователя.
  if ((inserted.meta?.changes || 0) > 0 && inviterId && inviterId !== userId) {
    const inviter = await db.prepare("SELECT id FROM users WHERE id = ?")
      .bind(inviterId).first();

    if (inviter) {
      await db.batch([
        db.prepare("UPDATE users SET balance = balance + 14 WHERE id = ?")
          .bind(inviterId),
        db.prepare(`
          INSERT INTO transactions (user_id, amount, type, reference, description, created_at)
          VALUES (?, 14, 'referral', ?, 'Награда за приглашённого пользователя', datetime('now'))
        `).bind(inviterId, `ref_${userId}`),
      ]);
    }
  }

  return userId;
}

async function handleDaily(env, chatId, userId) {
  const db = getDB(env);
  const today = new Date().toISOString().slice(0, 10);

  const result = await db.prepare(`
    INSERT OR IGNORE INTO daily_claims (user_id, claim_date, created_at)
    VALUES (?, ?, datetime('now'))
  `).bind(userId, today).run();

  if ((result.meta?.changes || 0) === 0) {
    await sendText(env, chatId, "⏳ Сегодня ты уже получил ежедневный бонус. Возвращайся завтра!");
    return;
  }

  await db.batch([
    db.prepare("UPDATE users SET balance = balance + 4 WHERE id = ?").bind(userId),
    db.prepare(`
      INSERT INTO transactions (user_id, amount, type, reference, description, created_at)
      VALUES (?, 4, 'daily', ?, 'Ежедневный бонус', datetime('now'))
    `).bind(userId, `daily_${userId}_${today}`),
  ]);

  const user = await db.prepare("SELECT balance FROM users WHERE id = ?").bind(userId).first();
  await sendText(env, chatId, `🎉 Начислено <b>+4 ⭐</b>!\nТвой баланс: <b>${user.balance} ⭐</b>`);
}

async function showReferrals(env, chatId, userId) {
  const username = String(env.BOT_USERNAME || "").replace(/^@/, "");
  if (!username) {
    await sendText(env, chatId, "Не задана переменная BOT_USERNAME в Cloudflare.");
    return;
  }

  const db = getDB(env);
  const count = await db.prepare(
    "SELECT COUNT(*) AS total FROM users WHERE referred_by = ?"
  ).bind(userId).first();

  const link = `https://t.me/${username}?start=${userId}`;
  await sendText(
    env,
    chatId,
    `👥 <b>ТВОЯ РЕФЕРАЛЬНАЯ ССЫЛКА</b>\n\nЗа каждого нового пользователя, который впервые запустит бота по твоей ссылке, ты получишь <b>14 ⭐</b>.\n\nПриглашено: <b>${count?.total || 0}</b>\n\n<code>${link}</code>`,
    {
      inline_keyboard: [
        [{ text: "📨 Поделиться ссылкой", url: `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent("Заходи в бота и получай звёзды!")}` }],
        [{ text: "⬅️ В меню", callback_data: "balance" }],
      ],
    }
  );
}

async function createPayment(env, chatId, userId, packageKey) {
  const pack = PACKAGES[packageKey];
  if (!pack) {
    await sendText(env, chatId, "Неизвестный пакет. Открой меню покупки ещё раз.");
    return;
  }
  if (!env.BANK_API_KEY || !env.BANK_WEBHOOK_SECRET) {
    await sendText(env, chatId, "Платёжная система пока не настроена. Обратись к администратору.");
    return;
  }

  const db = getDB(env);
  const orderId = crypto.randomUUID();
  const idempotencyKey = crypto.randomUUID();

  // Сначала сохраняем заказ. Если webhook придёт очень быстро, BANKA повторит его,
  // а обработчик сможет найти заказ после сохранения payment_id.
  await db.prepare(`
    INSERT INTO payments (order_id, user_id, stars, amount_rub, status, idempotency_key, created_at)
    VALUES (?, ?, ?, ?, 'creating', ?, datetime('now'))
  `).bind(orderId, userId, pack.stars, pack.rub, idempotencyKey).run();

  const callbackUrl = new URL("/banka/webhook", env.PUBLIC_URL || "https://example.invalid").toString();

  let response;
  try {
    response = await fetch(`${BANKA_API}/v1/payments`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.BANK_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        amount: pack.rub,
        currency: "RUB",
        description: `Покупка ${pack.stars} звёзд`,
        order_id: orderId,
        callback_url: callbackUrl,
        payer: { user_id: String(userId) },
      }),
    });
  } catch (error) {
    console.error("BANKA request failed:", error);
    await db.prepare("UPDATE payments SET status = 'error' WHERE order_id = ?")
      .bind(orderId).run();
    await sendText(env, chatId, "Не удалось связаться с платёжной системой. Попробуй позже.");
    return;
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.payment_id || !data.payment_url) {
    console.error("BANKA create payment error:", response.status, data);
    await db.prepare("UPDATE payments SET status = 'error' WHERE order_id = ?")
      .bind(orderId).run();
    await sendText(env, chatId, `Не удалось создать платёж (ошибка ${response.status}). Проверь настройки BANKA BOT или обратись к администратору.`);
    return;
  }

  await db.prepare(`
    UPDATE payments
    SET payment_id = ?, payment_url = ?, status = ?
    WHERE order_id = ?
  `).bind(data.payment_id, data.payment_url, data.status || "pending", orderId).run();

  await sendText(
    env,
    chatId,
    `⭐ <b>Заказ создан</b>\n\nПакет: <b>${pack.stars} ⭐</b>\nСтоимость: <b>${pack.rub} RUB</b>\n\nНажми кнопку ниже и оплати заказ. Звёзды поступят автоматически после подтверждения оплаты.`,
    {
      inline_keyboard: [
        [{ text: "💳 Перейти к оплате", url: data.payment_url }],
        [{ text: "⬅️ В меню", callback_data: "balance" }],
      ],
    }
  );
}

async function handleTelegramUpdate(env, update) {
  if (update.message?.from && update.message?.text) {
    const message = update.message;
    const chatId = message.chat.id;
    const text = message.text.trim();

    if (text.startsWith("/start")) {
      const payload = text.split(/\s+/)[1] || "";
      const userId = await registerUser(env, message.from, payload);
      await showMain(env, chatId, userId);
      return;
    }

    if (text === "/balance") {
      await showMain(env, chatId, String(message.from.id));
      return;
    }

    await sendText(env, chatId, "Используй /start, чтобы открыть главное меню.");
    return;
  }

  if (update.callback_query) {
    const query = update.callback_query;
    const chatId = query.message?.chat?.id;
    const userId = String(query.from.id);
    const data = query.data || "";

    await telegram(env, "answerCallbackQuery", { callback_query_id: query.id });

    if (data === "daily") {
      await handleDaily(env, chatId, userId);
    } else if (data === "balance") {
      await showMain(env, chatId, userId);
    } else if (data === "buy_menu") {
      await sendText(env, chatId, "⭐ <b>Выбери пакет звёзд:</b>", {
        inline_keyboard: [
          [{ text: "100 ⭐ — 100 ₽", callback_data: "buy:100" }],
          [{ text: "500 ⭐ — 450 ₽", callback_data: "buy:500" }],
          [{ text: "1000 ⭐ — 800 ₽", callback_data: "buy:1000" }],
          [{ text: "⬅️ В меню", callback_data: "balance" }],
        ],
      });
    } else if (data.startsWith("buy:")) {
      await createPayment(env, chatId, userId, data.slice(4));
    } else if (data === "referrals") {
      await showReferrals(env, chatId, userId);
    }
  }
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function handleBankaWebhook(request, env) {
  const rawBody = await request.text();
  const signature = request.headers.get("X-Webhook-Signature") || "";
  const expected = await hmacHex(env.BANK_WEBHOOK_SECRET || "", rawBody);

  if (!env.BANK_WEBHOOK_SECRET || !safeEqual(signature.toLowerCase(), expected)) {
    return new Response("Invalid signature", { status: 400 });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const payment = event.payment;
  if (!payment?.payment_id) return new Response("Missing payment_id", { status: 400 });

  const db = getDB(env);

  // События с одним event_id сохраняются для аудита. Само начисление дополнительно
  // защищено статусом платежа: повторный webhook не начислит звёзды второй раз.
  if (event.event_id) {
    await db.prepare(`
      INSERT OR IGNORE INTO webhook_events (event_id, event_type, received_at)
      VALUES (?, ?, datetime('now'))
    `).bind(String(event.event_id), String(event.event_type || "unknown")).run();
  }

  if (event.event_type === "payment.paid" && payment.status === "paid") {
    await db.batch([
      db.prepare(`
        INSERT OR IGNORE INTO transactions (user_id, amount, type, reference, description, created_at)
        SELECT user_id, stars, 'purchase', payment_id, 'Покупка звёзд через BANKA BOT', datetime('now')
        FROM payments
        WHERE payment_id = ? AND status IN ('pending', 'creating')
      `).bind(payment.payment_id),
      db.prepare(`
        UPDATE users
        SET balance = balance + (
          SELECT stars FROM payments
          WHERE payment_id = ? AND status IN ('pending', 'creating')
        )
        WHERE id = (
          SELECT user_id FROM payments
          WHERE payment_id = ? AND status IN ('pending', 'creating')
        )
      `).bind(payment.payment_id, payment.payment_id),
      db.prepare(`
        UPDATE payments SET status = 'paid', paid_at = datetime('now')
        WHERE payment_id = ? AND status IN ('pending', 'creating')
      `).bind(payment.payment_id),
    ]);

    const paid = await db.prepare(`
      SELECT p.user_id, p.stars, u.id
      FROM payments p JOIN users u ON u.id = p.user_id
      WHERE p.payment_id = ? AND p.status = 'paid'
    `).bind(payment.payment_id).first();

    // Уведомление пользователю не влияет на подтверждение платежа.
    if (paid) {
      try {
        await sendText(env, paid.user_id, `✅ Оплата подтверждена!\n\nНа твой баланс зачислено <b>${paid.stars} ⭐</b>.`);
      } catch (error) {
        console.error("Could not notify user:", error);
      }
    }
  } else if (payment.status && payment.status !== "paid") {
    await db.prepare(`
      UPDATE payments SET status = ?
      WHERE payment_id = ? AND status IN ('pending', 'creating')
    `).bind(String(payment.status), payment.payment_id).run();
  }

  return new Response("OK", { status: 200 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ ok: true, service: "tgstars-worker" });
      }

      if (request.method === "POST" && url.pathname === "/telegram") {
        const update = await request.json();
        await handleTelegramUpdate(env, update);
        return new Response("OK");
      }

      if (request.method === "POST" && url.pathname === "/banka/webhook") {
        return await handleBankaWebhook(request, env);
      }

      return new Response("Not found", { status: 404 });
    } catch (error) {
      console.error("Worker error:", error);
      return json({ ok: false, error: "Internal server error" }, 500);
    }
  },
};
