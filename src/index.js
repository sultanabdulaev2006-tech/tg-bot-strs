const CONFIG = {
  BOT_TOKEN: "8825875866:AAFBcUxZLtxIq4i2iiiVm_txmKMvFbLrNHI",
  BOT_USERNAME: "Dcbjjffffnjfffbot",
  ADMIN_ID: "7729315191",
  BANK_API_KEY: "bk_live_rPjgIqY-x5Fa4pX6-X896yhkqoYWR9DcQAM2GZXpji0",
  BANK_WEBHOOK_SECRET: "whsec_3e2w6iyalFMba_nNC8-h1Y_Z6gO3jVnEbW8jY5tIrxY",
  BANK_API_BASE: "https://api.banka.bot",
  WEBHOOK_PATH: "/banka/webhook",
};

const PACKAGES = {
  200: { stars: 200, rub: 100 },
  300: { stars: 300, rub: 150 },
  400: { stars: 400, rub: 200 },
};

const METHODS = {
  card: "Карта",
  sbp: "СБП",
  usdt: "USDT",
};

const MAIN_MENU = {
  inline_keyboard: [
    [
      { text: "⭐ Купить звёзды", callback_data: "menu_buy" },
      { text: "💸 Продать звёзды", callback_data: "menu_sell" },
    ],
    [
      { text: "📤 Отправить", callback_data: "menu_send" },
      { text: "👤 Мой профиль", callback_data: "menu_profile" },
    ],
    [
      { text: "📜 История", callback_data: "menu_history" },
      { text: "🛟 Поддержка", callback_data: "menu_support" },
    ],
  ],
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      return new Response("OK", { status: 200 });
    }

    if (request.method === "POST" && url.pathname === CONFIG.WEBHOOK_PATH) {
      return handleBankWebhook(request, env, ctx);
    }

    if (request.method === "POST") {
      const update = await request.json().catch(() => null);
      if (!update) return new Response("Bad JSON", { status: 400 });
      ctx.waitUntil(handleUpdate(update, env));
      return new Response("OK", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  },
};

const isAdmin = (id) => String(id) === String(CONFIG.ADMIN_ID).trim();

async function kvGet(db, k, fallback = null) {
  const row = await db.prepare("SELECT v FROM kv_store WHERE k = ?").bind(k).first();
  if (!row) return fallback;
  try {
    return JSON.parse(row.v);
  } catch {
    return row.v;
  }
}

async function kvSet(db, k, v) {
  const now = new Date().toISOString();
  const raw = typeof v === "string" ? v : JSON.stringify(v);
  await db
    .prepare(
      `INSERT INTO kv_store (k, v, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`
    )
    .bind(k, raw, now)
    .run();
}

async function kvDel(db, k) {
  await db.prepare("DELETE FROM kv_store WHERE k = ?").bind(k).run();
}

async function getUser(db, tgId, username = "") {
  const key = `user:${tgId}`;
  let u = await kvGet(db, key, null);
  if (!u) {
    u = { tg_id: tgId, username, balance: 0, created_at: new Date().toISOString() };
    await kvSet(db, key, u);
  } else if (username && u.username !== username) {
    u.username = username;
    await kvSet(db, key, u);
  }
  return u;
}

async function pushTx(db, tgId, delta, details) {
  const key = `tx:${tgId}`;
  const list = await kvGet(db, key, []);
  list.unshift({ delta, details, at: new Date().toISOString() });
  await kvSet(db, key, list.slice(0, 50));
}

async function createBankPayment({ orderId, amountRub, method, stars, tgId }) {
  if (!CONFIG.BANK_API_KEY || CONFIG.BANK_API_KEY.startsWith("ВСТАВЬ_")) {
    return { ok: false, error: "Не задан BANK_API_KEY" };
  }

  const res = await fetch(`${CONFIG.BANK_API_BASE}/v1/payments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${CONFIG.BANK_API_KEY}`,
    },
    body: JSON.stringify({
      amount: amountRub,
      currency: "RUB",
      order_id: orderId,
      method,
      description: `Покупка ${stars} звёзд`,
      metadata: { order_id: orderId, tg_id: tgId, stars, method },
    }),
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    return {
      ok: false,
      error: data?.message || data?.error || `HTTP ${res.status}`,
    };
  }

  const payUrl =
    data.payment_url ||
    data.pay_url ||
    data.url ||
    data.checkout_url ||
    data.data?.payment_url ||
    data.data?.pay_url ||
    data.data?.url ||
    "";

  if (!payUrl || !/^https?:\/\//i.test(payUrl)) {
    return { ok: false, error: "API не вернул ссылку на оплату" };
  }

  return {
    ok: true,
    payUrl,
    paymentId: data.id || data.payment_id || data.data?.id || "",
  };
}

async function handleUpdate(update, env) {
  const db = env.DB;
  if (update.message) {
    await handleMessage(update.message, db);
  } else if (update.callback_query) {
    await handleCallback(update.callback_query, db);
  }
}

async function handleMessage(msg, db) {
  const chatId = msg.chat.id;
  const tgId = msg.from.id;
  const username = msg.from.username || "";
  const text = (msg.text || "").trim();
  const user = await getUser(db, tgId, username);

  if (text === "/start" || text === "/menu") {
    return tgSend(chatId, `✨ <b>STARS VAULT</b>\nБаланс: <b>${user.balance} ★</b>`, MAIN_MENU);
  }

  if (isAdmin(tgId)) {
    if (text.startsWith("/db_list")) {
      const prefix = text.split(/\s+/)[1] || "";
      const res = prefix
        ? await db.prepare("SELECT k FROM kv_store WHERE k LIKE ? LIMIT 40").bind(`${prefix}%`).all()
        : await db.prepare("SELECT k FROM kv_store LIMIT 40").all();
      const keys = (res.results || []).map((r) => `• <code>${esc(r.k)}</code>`).join("\n") || "Пусто";
      return tgSend(chatId, `🗂 <b>Ключи:</b>\n${keys}`);
    }

    if (text.startsWith("/db_get ")) {
      const k = text.slice(8).trim();
      const val = await kvGet(db, k, null);
      return tgSend(chatId, `<code>${esc(k)}</code>:\n<pre>${esc(JSON.stringify(val, null, 2))}</pre>`);
    }

    if (text.startsWith("/db_set ")) {
      const match = text.match(/^\/db_set\s+(\S+)\s+([\s\S]+)$/);
      if (!match) return tgSend(chatId, "Формат: <code>/db_set ключ json_или_текст</code>");
      const [, k, rawVal] = match;
      let parsed = rawVal;
      try {
        parsed = JSON.parse(rawVal);
      } catch {}
      await kvSet(db, k, parsed);
      return tgSend(chatId, `✅ Сохранено: <code>${esc(k)}</code>`);
    }

    if (text.startsWith("/db_del ")) {
      const k = text.slice(8).trim();
      await kvDel(db, k);
      return tgSend(chatId, `🗑 Удалено: <code>${esc(k)}</code>`);
    }

    if (text.startsWith("/balance ")) {
      const [, idStr, balStr] = text.split(/\s+/);
      const targetId = Number(idStr);
      const bal = Number(balStr);
      if (!Number.isInteger(targetId) || Number.isNaN(bal)) {
        return tgSend(chatId, "Формат: <code>/balance ID 500</code>");
      }
      const u = await getUser(db, targetId);
      u.balance = bal;
      await kvSet(db, `user:${targetId}`, u);
      return tgSend(chatId, `✅ Баланс <code>${targetId}</code> = <b>${u.balance} ★</b>`);
    }

    if (text.startsWith("/confirm ")) {
      const orderId = text.slice(9).trim();
      const resMsg = await creditOrder(db, orderId, "ручное подтверждение");
      return tgSend(chatId, resMsg);
    }
  }

  if (text.startsWith("/send ")) {
    const [, targetStr, starsStr] = text.split(/\s+/);
    const targetId = Number(targetStr);
    const stars = Number(starsStr);
    if (!Number.isInteger(targetId) || !PACKAGES[stars] || targetId === tgId) {
      return tgSend(chatId, "Формат: <code>/send ID_ПОЛУЧАТЕЛЯ 200</code> (200, 300, 400 ★)", MAIN_MENU);
    }
    if (user.balance < stars) {
      return tgSend(chatId, `Недостаточно звёзд. Баланс: <b>${user.balance} ★</b>.`, MAIN_MENU);
    }
    const target = await getUser(db, targetId);
    user.balance -= stars;
    target.balance += stars;
    await kvSet(db, `user:${tgId}`, user);
    await kvSet(db, `user:${targetId}`, target);
    await pushTx(db, tgId, -stars, `Перевод ${targetId}`);
    await pushTx(db, targetId, stars, `Перевод от ${tgId}`);
    await tgSend(chatId, `✅ Отправлено <b>${stars} ★</b> пользователю <code>${targetId}</code>.`, MAIN_MENU);
    await tgSend(targetId, `🎁 Вам поступило <b>${stars} ★</b> от <code>${tgId}</code>.`);
    return;
  }

  const ticketId = `ticket:${Date.now()}_${tgId}`;
  await kvSet(db, ticketId, { tg_id: tgId, username, text, at: new Date().toISOString() });
  if (CONFIG.ADMIN_ID) {
    await tgSend(CONFIG.ADMIN_ID, `🛟 Тикет <code>${ticketId}</code> от <code>${tgId}</code>:\n${esc(text)}`);
  }
  await tgSend(chatId, "✅ Сообщение отправлено в поддержку.", MAIN_MENU);
}

async function handleCallback(cq, db) {
  const chatId = cq.message.chat.id;
  const messageId = cq.message.message_id;
  const tgId = cq.from.id;
  const username = cq.from.username || "";
  const data = cq.data || "";
  const user = await getUser(db, tgId, username);
  await tgAnswer(cq.id);

  if (data === "back_main") {
    return tgEdit(chatId, messageId, `✨ <b>STARS VAULT</b>\nБаланс: <b>${user.balance} ★</b>`, MAIN_MENU);
  }

  if (data === "menu_buy") {
    return tgEdit(chatId, messageId, "⭐ <b>Выберите пакет для покупки:</b>", {
      inline_keyboard: [
        [{ text: "200 ★ — 100 ₽", callback_data: "buy_200" }],
        [{ text: "300 ★ — 150 ₽", callback_data: "buy_300" }],
        [{ text: "400 ★ — 200 ₽", callback_data: "buy_400" }],
        [{ text: "⬅️ Назад", callback_data: "back_main" }],
      ],
    });
  }

  if (data.startsWith("buy_")) {
    const pkg = PACKAGES[Number(data.slice(4))];
    if (!pkg) return;
    return tgEdit(
      chatId,
      messageId,
      `🧾 <b>Информация о покупке</b>\n\nПакет: <b>${pkg.stars} звёзд</b>\nОплата: <b>${pkg.rub} рублей</b>`,
      {
        inline_keyboard: [
          [{ text: "💳 Оплатить", callback_data: `methods_${pkg.stars}` }],
          [{ text: "⬅️ Назад", callback_data: "menu_buy" }],
        ],
      }
    );
  }

  if (data.startsWith("methods_")) {
    const pkg = PACKAGES[Number(data.slice(8))];
    if (!pkg) return;
    return tgEdit(chatId, messageId, `Способ оплаты для <b>${pkg.stars} ★</b> (${pkg.rub} ₽):`, {
      inline_keyboard: [
        [{ text: "💳 Карта", callback_data: `pay_${pkg.stars}_card` }],
        [{ text: "⚡ СБП", callback_data: `pay_${pkg.stars}_sbp` }],
        [{ text: "🪙 USDT", callback_data: `pay_${pkg.stars}_usdt` }],
        [{ text: "⬅️ Назад", callback_data: `buy_${pkg.stars}` }],
      ],
    });
  }

  if (data.startsWith("pay_")) {
    const [, starsStr, method] = data.split("_");
    const pkg = PACKAGES[Number(starsStr)];
    if (!pkg || !METHODS[method]) return;

    const orderId = `ord_${tgId}_${Date.now()}`;
    const payment = await createBankPayment({
      orderId,
      amountRub: pkg.rub,
      method,
      stars: pkg.stars,
      tgId,
    });

    await kvSet(db, `order:${orderId}`, {
      id: orderId,
      tg_id: tgId,
      type: "buy",
      stars: pkg.stars,
      rub: pkg.rub,
      method,
      status: "pending",
      payment_id: payment.ok ? payment.paymentId : "",
      pay_url: payment.ok ? payment.payUrl : "",
      created_at: new Date().toISOString(),
    });

    if (CONFIG.ADMIN_ID) {
      await tgSend(
        CONFIG.ADMIN_ID,
        `🧾 <b>Новый заказ</b>\nID: <code>${orderId}</code>\nПокупатель: <code>${tgId}</code>\nПакет: <b>${pkg.stars} ★</b> (${pkg.rub} ₽)\nСпособ: <b>${METHODS[method]}</b>\nAPI: ${payment.ok ? "ссылка создана" : esc(payment.error)}\nПодтвердить: <code>/confirm ${orderId}</code>`
      );
    }

    if (!payment.ok) {
      return tgEdit(
        chatId,
        messageId,
        `⏳ Заказ <code>${orderId}</code> создан, но не удалось получить ссылку от BANKA BOT (${esc(payment.error)}). Попробуйте позже или обратитесь в поддержку.`,
        { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] }
      );
    }

    return tgEdit(
      chatId,
      messageId,
      `💳 <b>Оплата заказа</b>\n\nНомер: <code>${orderId}</code>\nПакет: <b>${pkg.stars} ★</b>\nСумма: <b>${pkg.rub} ₽</b>\nСпособ: <b>${METHODS[method]}</b>\n\nНажмите кнопку ниже, чтобы перейти на страницу оплаты. После оплаты звёзды зачислятся автоматически.`,
      {
        inline_keyboard: [
          [{ text: `🔗 Перейти к оплате (${METHODS[method]})`, url: payment.payUrl }],
          [{ text: "⬅️ В меню", callback_data: "back_main" }],
        ],
      }
    );
  }

  if (data === "menu_sell") {
    return tgEdit(chatId, messageId, "💸 <b>Выберите пакет для продажи:</b>", {
      inline_keyboard: [
        [{ text: "200 ★ — 100 ₽", callback_data: "sell_200" }],
        [{ text: "300 ★ — 150 ₽", callback_data: "sell_300" }],
        [{ text: "400 ★ — 200 ₽", callback_data: "sell_400" }],
        [{ text: "⬅️ Назад", callback_data: "back_main" }],
      ],
    });
  }

  if (data.startsWith("sell_")) {
    const pkg = PACKAGES[Number(data.slice(5))];
    if (!pkg) return;
    if (user.balance < pkg.stars) {
      return tgEdit(chatId, messageId, `❌ Недостаточно звёзд. Баланс: <b>${user.balance} ★</b>.`, {
        inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "menu_sell" }]],
      });
    }

    const orderId = `sell_${tgId}_${Date.now()}`;
    user.balance -= pkg.stars;
    await kvSet(db, `user:${tgId}`, user);
    await kvSet(db, `order:${orderId}`, {
      id: orderId,
      tg_id: tgId,
      type: "sell",
      stars: pkg.stars,
      rub: pkg.rub,
      status: "pending",
      created_at: new Date().toISOString(),
    });
    await pushTx(db, tgId, -pkg.stars, `Продажа ${pkg.rub} ₽ (${orderId})`);

    if (CONFIG.ADMIN_ID) {
      await tgSend(
        CONFIG.ADMIN_ID,
        `💸 <b>Заявка на продажу</b>\nID: <code>${orderId}</code>\nПользователь: <code>${tgId}</code>\nПакет: <b>${pkg.stars} ★</b> (${pkg.rub} ₽)`
      );
    }

    return tgEdit(chatId, messageId, `✅ Заявка <code>${orderId}</code> создана.`, {
      inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]],
    });
  }

  if (data === "menu_send") {
    return tgEdit(chatId, messageId, "📤 Отправьте: <code>/send ID_ПОЛУЧАТЕЛЯ 200</code>", {
      inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "back_main" }]],
    });
  }

  if (data === "menu_profile") {
    const ref = CONFIG.BOT_USERNAME ? `\nРеф: https://t.me/${CONFIG.BOT_USERNAME}?start=${tgId}` : "";
    return tgEdit(chatId, messageId, `👤 ID: <code>${tgId}</code>\nБаланс: <b>${user.balance} ★</b>${ref}`, {
      inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "back_main" }]],
    });
  }

  if (data === "menu_history") {
    const txs = (await kvGet(db, `tx:${tgId}`, [])).slice(0, 10);
    const lines = txs.length
      ? txs.map((t) => `• ${t.delta > 0 ? "+" : ""}${t.delta} ★ — ${esc(t.details)}`).join("\n")
      : "Пока пусто.";
    return tgEdit(chatId, messageId, `📜 <b>История</b>\n\n${lines}`, {
      inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "back_main" }]],
    });
  }

  if (data === "menu_support") {
    return tgEdit(chatId, messageId, "🛟 Напишите сообщение следующим сообщением.", {
      inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "back_main" }]],
    });
  }
}

async function handleBankWebhook(request, env) {
  const raw = await request.text();
  const sig = request.headers.get("X-Webhook-Signature") || "";

  if (CONFIG.BANK_WEBHOOK_SECRET && sig && !(await verifyHmac(raw, sig, CONFIG.BANK_WEBHOOK_SECRET))) {
    return new Response("Invalid signature", { status: 401 });
  }

  const ev = JSON.parse(raw || "{}");
  const status = ev.status || ev.data?.status || "";
  const orderId = ev.order_id || ev.data?.order_id || ev.metadata?.order_id || "";

  if (!orderId) return new Response("Missing order_id", { status: 400 });
  if (!["paid", "succeeded", "completed"].includes(status)) {
    return new Response("Ignored", { status: 200 });
  }

  const msg = await creditOrder(env.DB, orderId, "вебхук BANKA BOT");
  return new Response(msg, { status: 200 });
}

async function creditOrder(db, orderId, source) {
  const order = await kvGet(db, `order:${orderId}`, null);
  if (!order) return "Заказ не найден.";
  if (order.status === "paid") return "Уже оплачен.";

  order.status = "paid";
  await kvSet(db, `order:${orderId}`, order);

  const u = await getUser(db, order.tg_id);
  u.balance += order.stars;
  await kvSet(db, `user:${order.tg_id}`, u);
  await pushTx(db, order.tg_id, order.stars, `Покупка ${order.stars} ★ (${source})`);

  await tgSend(order.tg_id, `✅ Оплата подтверждена! На баланс начислено <b>${order.stars} ★</b>.`);
  return `Подтверждён ${orderId}`;
}

async function verifyHmac(body, sigHeader, secret) {
  const clean = sigHeader.replace(/^sha256=/i, "").trim().toLowerCase();
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const buf = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === clean;
}

const tgSend = (chatId, text, replyMarkup = null) =>
  fetch(`https://api.telegram.org/bot${CONFIG.BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  });

const tgEdit = (chatId, messageId, text, replyMarkup = null) =>
  fetch(`https://api.telegram.org/bot${CONFIG.BOT_TOKEN}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  });

const tgAnswer = (id) =>
  fetch(`https://api.telegram.org/bot${CONFIG.BOT_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: id }),
  });

const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
