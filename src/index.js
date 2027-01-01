const PACKAGES = {
  "100": { stars: 100, price: 100 },
  "500": { stars: 500, price: 450 },
  "1000": { stars: 1000, price: 800 }
};

const db = (env) => env.DB;

async function tg(env, method, data) {
  const r = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await r.json();
  if (!result.ok) throw new Error("Telegram API error");
  return result.result;
}

async function send(env, chat, text, keyboard) {
  return tg(env, "sendMessage", {
    chat_id: chat,
    text,
    parse_mode: "HTML",
    reply_markup: keyboard
  });
}

function menu() {
  return {
    inline_keyboard: [
      [{ text: "🎁 Ежедневный бонус +4 ⭐", callback_data: "daily" }],
      [
        { text: "⭐ Купить звёзды", callback_data: "buy" },
        { text: "👥 Рефералы", callback_data: "refs" }
      ],
      [{ text: "💰 Мой баланс", callback_data: "balance" }]
    ]
  };
}

async function register(env, user, ref) {
  const id = String(user.id);
  const inviter = /^\d+$/.test(ref || "") && ref !== id
    ? ref : null;

  const result = await db(env).prepare(`
    INSERT OR IGNORE INTO users
    (id, username, first_name, balance, referred_by)
    VALUES (?, ?, ?, 0, ?)
  `).bind(
    id,
    user.username || "",
    user.first_name || "",
    inviter
  ).run();

  if (result.meta.changes > 0 && inviter) {
    await db(env).batch([
      db(env).prepare(`
        UPDATE users SET balance = balance + 14 WHERE id = ?
      `).bind(inviter),

      db(env).prepare(`
        INSERT INTO transactions
        (user_id, amount, type, reference, description)
        VALUES (?, 14, 'referral', ?, 'Реферальная награда')
      `).bind(inviter, `ref_${id}`)
    ]);
  }

  return id;
}

async function balance(env, chat, id) {
  const user = await db(env).prepare(
    "SELECT balance FROM users WHERE id = ?"
  ).bind(id).first();

  await send(
    env,
    chat,
    `⭐ <b>ТВОЙ БАЛАНС: ${user?.balance || 0} ⭐</b>\n\nВыбери действие:`,
    menu()
  );
}

async function daily(env, chat, id) {
  const today = new Date().toISOString().slice(0, 10);

  const result = await db(env).prepare(`
    INSERT OR IGNORE INTO daily_claims (user_id, claim_date)
    VALUES (?, ?)
  `).bind(id, today).run();

  if (!result.meta.changes) {
    return send(env, chat, "⏳ Ты уже получил бонус сегодня!");
  }

  await db(env).batch([
    db(env).prepare(`
      UPDATE users SET balance = balance + 4 WHERE id = ?
    `).bind(id),

    db(env).prepare(`
      INSERT INTO transactions
      (user_id, amount, type, reference, description)
      VALUES (?, 4, 'daily', ?, 'Ежедневный бонус')
    `).bind(id, `daily_${id}_${today}`)
  ]);

  const user = await db(env).prepare(
    "SELECT balance FROM users WHERE id = ?"
  ).bind(id).first();

  await send(
    env,
    chat,
    `🎉 Начислено <b>+4 ⭐</b>\n\nТвой баланс: <b>${user.balance} ⭐</b>`,
    menu()
  );
}

async function referrals(env, chat, id) {
  const username = env.BOT_USERNAME.replace("@", "");

  const result = await db(env).prepare(`
    SELECT COUNT(*) AS total FROM users WHERE referred_by = ?
  `).bind(id).first();

  const link = `https://t.me/${username}?start=${id}`;

  await send(
    env,
    chat,
    `👥 <b>РЕФЕРАЛЬНАЯ ПРОГРАММА</b>\n\nЗа каждого нового пользователя: <b>+14 ⭐</b>\n\nПриглашено: ${result.total}\n\nТвоя ссылка:\n<code>${link}</code>`,
    {
      inline_keyboard: [
        [{
          text: "📨 Поделиться ссылкой",
          url: `https://t.me/share/url?url=${encodeURIComponent(link)}`
        }],
        [{ text: "⬅️ Меню", callback_data: "balance" }]
      ]
    }
  );
}

async function buyMenu(env, chat) {
  await send(env, chat, "⭐ <b>ВЫБЕРИ ПАКЕТ:</b>", {
    inline_keyboard: [
      [{ text: "100 ⭐ — 100 ₽", callback_data: "buy:100" }],
      [{ text: "500 ⭐ — 450 ₽", callback_data: "buy:500" }],
      [{ text: "1000 ⭐ — 800 ₽", callback_data: "buy:1000" }],
      [{ text: "⬅️ Меню", callback_data: "balance" }]
    ]
  });
}

async function createPayment(env, chat, id, key) {
  const pack = PACKAGES[key];

  if (!pack) return;

  const order = crypto.randomUUID();
  const idem = crypto.randomUUID();
  const callback = env.PUBLIC_URL.replace(/\/$/, "") +
    "/banka/webhook";

  await db(env).prepare(`
    INSERT INTO payments
    (order_id, user_id, stars, amount, status, idem)
    VALUES (?, ?, ?, ?, 'creating', ?)
  `).bind(order, id, pack.stars, pack.price, idem).run();

  const response = await fetch(
    "https://api.banka.bot/v1/payments",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.BANK_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idem
      },
      body: JSON.stringify({
        amount: pack.price,
        currency: "RUB",
        order_id: order,
        description: `Покупка ${pack.stars} звёзд`,
        payer: { user_id: String(id) },
        callback_url: callback
      })
    }
  );

  const payment = await response.json();

  if (!response.ok || !payment.payment_id || !payment.payment_url) {
    console.error("BANKA error", response.status, payment);
    await db(env).prepare(
      "UPDATE payments SET status = 'error' WHERE order_id = ?"
    ).bind(order).run();

    return send(env, chat, "❌ Не удалось создать платёж. Попробуй позже.");
  }

  await db(env).prepare(`
    UPDATE payments
    SET payment_id = ?, status = ?, payment_url = ?
    WHERE order_id = ?
  `).bind(
    payment.payment_id,
    payment.status || "pending",
    payment.payment_url,
    order
  ).run();

  await send(
    env,
    chat,
    `⭐ <b>ЗАКАЗ СОЗДАН</b>\n\nПакет: ${pack.stars} ⭐\nСтоимость: ${pack.price} ₽\n\nПосле подтверждения оплаты звёзды автоматически поступят на баланс.`,
    {
      inline_keyboard: [
        [{ text: "💳 ОПЛАТИТЬ", url: payment.payment_url }],
        [{ text: "⬅️ Меню", callback_data: "balance" }]
      ]
    }
  );
}

async function handleUpdate(env, update) {
  if (update.message?.text) {
    const msg = update.message;
    const id = String(msg.from.id);

    if (msg.text.startsWith("/start")) {
      const ref = msg.text.split(" ")[1] || "";
      const userId = await register(env, msg.from, ref);
      return balance(env, msg.chat.id, userId);
    }

    if (msg.text === "/balance") {
      return balance(env, msg.chat.id, id);
    }
  }

  if (update.callback_query) {
    const q = update.callback_query;
    const id = String(q.from.id);
    const chat = q.message.chat.id;

    await tg(env, "answerCallbackQuery", {
      callback_query_id: q.id
    });

    switch (q.data) {
      case "balance":
        return balance(env, chat, id);
      case "daily":
        return daily(env, chat, id);
      case "refs":
        return referrals(env, chat, id);
      case "buy":
        return buyMenu(env, chat);
      default:
        if (q.data.startsWith("buy:")) {
          return createPayment(env, chat, id, q.data.split(":")[1]);
        }
    }
  }
}

async function verifySignature(secret, raw, signature) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(raw)
  );

  const expected = [...new Uint8Array(signed)]
    .map(x => x.toString(16).padStart(2, "0"))
    .join("");

  if (!signature || signature.length !== expected.length) return false;

  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signature.toLowerCase().charCodeAt(i);
  }

  return diff === 0;
}

async function webhook(request, env) {
  const raw = await request.text();
  const signature = request.headers.get("X-Webhook-Signature");

  if (!await verifySignature(env.BANK_WEBHOOK_SECRET, raw, signature)) {
    return new Response("Invalid signature", { status: 400 });
  }

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const payment = event.payment;

  if (event.event_type !== "payment.paid" ||
      payment?.status !== "paid" ||
      !payment.payment_id) {
    return new Response("OK");
  }

  const database = db(env);

  // Транзакция: один платёж может зачислить звёзды только один раз.
  await database.batch([
    database.prepare(`
      UPDATE payments
      SET status = 'paid'
      WHERE payment_id = ? AND status IN ('pending', 'creating')
    `).bind(payment.payment_id),

    database.prepare(`
      INSERT OR IGNORE INTO transactions
      (user_id, amount, type, reference, description)
      SELECT user_id, stars, 'purchase', payment_id,
             'Покупка через BANKA BOT'
      FROM payments
      WHERE payment_id = ? AND status = 'paid'
    `).bind(payment.payment_id),

    database.prepare(`
      UPDATE users
      SET balance = balance + (
        SELECT amount FROM transactions
        WHERE reference = ? AND type = 'purchase'
      )
      WHERE id = (
        SELECT user_id FROM transactions
        WHERE reference = ? AND type = 'purchase'
      )
      AND changes() = 1
    `).bind(payment.payment_id, payment.payment_id)
  ]);

  const row = await database.prepare(`
    SELECT user_id, amount FROM transactions
    WHERE reference = ? AND type = 'purchase'
  `).bind(payment.payment_id).first();

  if (row) {
    try {
      await send(
        env,
        row.user_id,
        `✅ Оплата подтверждена!\n\nЗачислено: <b>+${row.amount} ⭐</b>`
      );
    } catch (e) {
      console.error("Notification error", e);
    }
  }

  return new Response("OK");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/health") {
        return Response.json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === "/telegram") {
        const update = await request.json();
        await handleUpdate(env, update);
        return new Response("OK");
      }

      if (request.method === "POST" &&
          url.pathname === "/banka/webhook") {
        return webhook(request, env);
      }

      return new Response("Not found", { status: 404 });

    } catch (error) {
      console.error(error);
      return new Response("Internal error", { status: 500 });
    }
  }
};
