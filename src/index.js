import welcomePhoto from "../IMG_20270101_235819_548.jpg";
import {
  ADMIN_ID,
  BANK_API_BASE,
  BANK_API_KEY,
  BANK_WEBHOOK_SECRET,
  BOT_TOKEN,
  BOT_USERNAME,
  TELEGRAM_API_BASE,
  WEBHOOK_PATH,
} from "./config.js";

const STAR_COUNTS = [100, 150, 250, 350, 500, 750, 1000, 1500, 2500, 5000];
const PRICE_PER_STAR = 1.08;
const DAILY_BONUS_STARS = 2;
const DAILY_BONUS_MS = 24 * 60 * 60 * 1000;
const REFERRAL_BONUS_STARS = 12;

const WELCOME_CAPTION =
  "🌟 Добро пожаловать!\n\nЗдесь можно приобрести Премиум и Telegram звезды без верификации KYC и дешевле чем в приложении.";

const PACKAGES = Object.fromEntries(
  STAR_COUNTS.map((stars) => [stars, { stars, rub: Math.round(stars * PRICE_PER_STAR) }])
);

const PREMIUM_PLANS = {
  3: { months: 3, rub: 1290 },
  6: { months: 6, rub: 1790 },
  12: { months: 12, rub: 2990 },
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
      { text: "👑 Купить премиум", callback_data: "menu_premium" },
    ],
    [
      { text: "⭐️ Продать звёзды", callback_data: "menu_sell" },
      { text: "🌟 Вывести", callback_data: "menu_withdraw" },
    ],
    [
      { text: "🎁 Бонус +2 🌟", callback_data: "claim_bonus" },
      { text: "📤 Отправить", callback_data: "menu_send" },
    ],
    [
      { text: "👤 Мой профиль", callback_data: "menu_profile" },
      { text: "📜 История", callback_data: "menu_history" },
    ],
    [{ text: "🛟 Поддержка", callback_data: "menu_support" }],
  ],
};

function buildPackageKeyboard(prefix) {
  const rows = [];
  for (let i = 0; i < STAR_COUNTS.length; i += 2) {
    const row = [];
    for (let j = i; j < i + 2 && j < STAR_COUNTS.length; j++) {
      const pkg = PACKAGES[STAR_COUNTS[j]];
      row.push({
        text: `${pkg.stars} 🌟 — ${pkg.rub} ₽`,
        callback_data: `${prefix}_${pkg.stars}`,
      });
    }
    rows.push(row);
  }
  rows.push([{ text: "⬅️ Назад", callback_data: "back_main" }]);
  return { inline_keyboard: rows };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      return new Response("OK", { status: 200 });
    }

    if (request.method === "POST" && url.pathname === WEBHOOK_PATH) {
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

const isAdmin = (id) => String(id) === String(ADMIN_ID).trim();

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
    u = {
      tg_id: tgId,
      username,
      balance: 0,
      invited_by: null,
      referrals_count: 0,
      last_bonus_at: 0,
      created_at: new Date().toISOString(),
    };
    await kvSet(db, key, u);
  } else {
    let changed = false;
    if (username && u.username !== username) {
      u.username = username;
      changed = true;
    }
    if (typeof u.referrals_count !== "number") {
      u.referrals_count = 0;
      changed = true;
    }
    if (typeof u.last_bonus_at !== "number") {
      u.last_bonus_at = 0;
      changed = true;
    }
    if (changed) await kvSet(db, key, u);
  }
  return u;
}

async function pushTx(db, tgId, delta, details) {
  const key = `tx:${tgId}`;
  const list = await kvGet(db, key, []);
  list.unshift({ delta, details, at: new Date().toISOString() });
  await kvSet(db, key, list.slice(0, 50));
}

async function createBankPayment({ orderId, amountRub, method, description, metadata }) {
  if (!BANK_API_KEY || BANK_API_KEY.startsWith("ВСТАВЬ_")) {
    return { ok: false, error: "Не задан BANK_API_KEY" };
  }

  const res = await fetch(`${BANK_API_BASE}/v1/payments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${BANK_API_KEY}`,
    },
    body: JSON.stringify({
      amount: amountRub,
      currency: "RUB",
      order_id: orderId,
      method,
      description,
      metadata: { order_id: orderId, ...metadata },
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

async function sendWelcome(chatId, balance) {
  const text = `${WELCOME_CAPTION}\n\nБаланс: <b>${balance} 🌟</b>`;
  const res = await tgSendWelcomePhoto(chatId, text, MAIN_MENU);
  const data = await res.json().catch(() => null);
  if (data?.ok) return;
  return tgSend(chatId, text, MAIN_MENU);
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
  const isNew = !(await kvGet(db, `user:${tgId}`, null));
  const user = await getUser(db, tgId, username);

  if (text === "/start" || text.startsWith("/start ") || text === "/menu") {
    const startParam = text.startsWith("/start ") ? text.slice(7).trim() : "";
    const refId = Number(startParam);

    if (
      isNew &&
      Number.isInteger(refId) &&
      refId > 0 &&
      refId !== tgId &&
      !user.invited_by
    ) {
      const inviter = await kvGet(db, `user:${refId}`, null);
      if (inviter) {
        user.invited_by = refId;
        inviter.balance = (inviter.balance || 0) + REFERRAL_BONUS_STARS;
        inviter.referrals_count = (inviter.referrals_count || 0) + 1;
        await kvSet(db, `user:${tgId}`, user);
        await kvSet(db, `user:${refId}`, inviter);
        await pushTx(db, refId, REFERRAL_BONUS_STARS, `Реферал ${tgId}`);
        await tgSend(
          refId,
          `👥 По вашей ссылке зарегистрировался пользователь <code>${tgId}</code>! Начислено <b>+${REFERRAL_BONUS_STARS} 🌟</b>.`
        );
      }
    }

    return sendWelcome(chatId, user.balance);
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
      return tgSend(chatId, `✅ Баланс <code>${targetId}</code> = <b>${u.balance} 🌟</b>`);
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
    if (!Number.isInteger(targetId) || !Number.isInteger(stars) || stars <= 0 || targetId === tgId) {
      return tgSend(chatId, "Формат: <code>/send ID_ПОЛУЧАТЕЛЯ 100</code>", MAIN_MENU);
    }
    if (user.balance < stars) {
      return tgSend(chatId, `Недостаточно звёзд. Баланс: <b>${user.balance} 🌟</b>.`, MAIN_MENU);
    }
    const target = await getUser(db, targetId);
    user.balance -= stars;
    target.balance += stars;
    await kvSet(db, `user:${tgId}`, user);
    await kvSet(db, `user:${targetId}`, target);
    await pushTx(db, tgId, -stars, `Перевод ${targetId}`);
    await pushTx(db, targetId, stars, `Перевод от ${tgId}`);
    await tgSend(chatId, `✅ Отправлено <b>${stars} 🌟</b> пользователю <code>${targetId}</code>.`, MAIN_MENU);
    await tgSend(targetId, `🎁 Вам поступило <b>${stars} 🌟</b> от <code>${tgId}</code>.`);
    return;
  }

  const ticketId = `ticket:${Date.now()}_${tgId}`;
  await kvSet(db, ticketId, { tg_id: tgId, username, text, at: new Date().toISOString() });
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
    return sendWelcome(chatId, user.balance);
  }

  if (data === "claim_bonus") {
    const now = Date.now();
    const leftMs = (user.last_bonus_at || 0) + DAILY_BONUS_MS - now;
    if (leftMs > 0) {
      const hours = Math.ceil(leftMs / (60 * 60 * 1000));
      return tgSend(
        chatId,
        `⏳ Ежедневный бонус уже получен. Следующий через ~<b>${hours} ч</b>.`,
        { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] }
      );
    }

    user.last_bonus_at = now;
    user.balance += DAILY_BONUS_STARS;
    await kvSet(db, `user:${tgId}`, user);
    await pushTx(db, tgId, DAILY_BONUS_STARS, "Ежедневный бонус");

    return tgSend(
      chatId,
      `🎁 Вы получили <b>+${DAILY_BONUS_STARS} 🌟</b>!\nБаланс: <b>${user.balance} 🌟</b>`,
      { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] }
    );
  }

  if (data === "menu_buy") {
    const kb = buildPackageKeyboard("buy");
    const text = "⭐ <b>Выберите пакет для покупки</b> (100 🌟 = 108 ₽):";
    if (cq.message.photo) return tgSend(chatId, text, kb);
    return tgEdit(chatId, messageId, text, kb);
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

  if (data === "menu_premium") {
    const kb = {
      inline_keyboard: [
        [{ text: "👑 3 месяца — 1290 ₽", callback_data: "prem_3" }],
        [{ text: "👑 6 месяцев — 1790 ₽", callback_data: "prem_6" }],
        [{ text: "👑 12 месяцев — 2990 ₽", callback_data: "prem_12" }],
        [{ text: "⬅️ Назад", callback_data: "back_main" }],
      ],
    };
    const text = "👑 <b>Выберите срок Telegram Premium:</b>";
    if (cq.message.photo) return tgSend(chatId, text, kb);
    return tgEdit(chatId, messageId, text, kb);
  }

  if (data.startsWith("prem_")) {
    const plan = PREMIUM_PLANS[Number(data.slice(5))];
    if (!plan) return;
    return tgEdit(
      chatId,
      messageId,
      `👑 <b>Telegram Premium</b>\n\nСрок: <b>${plan.months} мес.</b>\nОплата: <b>${plan.rub} ₽</b>`,
      {
        inline_keyboard: [
          [{ text: "💳 Карта", callback_data: `payprem_${plan.months}_card` }],
          [{ text: "⚡ СБП", callback_data: `payprem_${plan.months}_sbp` }],
          [{ text: "🪙 USDT", callback_data: `payprem_${plan.months}_usdt` }],
          [{ text: "⬅️ Назад", callback_data: "menu_premium" }],
        ],
      }
    );
  }

  if (data.startsWith("payprem_")) {
    const [, monthsStr, method] = data.split("_");
    const plan = PREMIUM_PLANS[Number(monthsStr)];
    if (!plan || !METHODS[method]) return;

    const orderId = `prem_${tgId}_${Date.now()}`;
    const payment = await createBankPayment({
      orderId,
      amountRub: plan.rub,
      method,
      description: `Telegram Premium ${plan.months} мес.`,
      metadata: { tg_id: tgId, months: plan.months, method, kind: "premium" },
    });

    await kvSet(db, `order:${orderId}`, {
      id: orderId,
      tg_id: tgId,
      type: "premium",
      months: plan.months,
      rub: plan.rub,
      method,
      status: "pending",
      payment_id: payment.ok ? payment.paymentId : "",
      pay_url: payment.ok ? payment.payUrl : "",
      created_at: new Date().toISOString(),
    });

    if (!payment.ok) {
      return tgEdit(
        chatId,
        messageId,
        `⏳ Заказ <code>${orderId}</code> создан, но не удалось получить ссылку от BANKA BOT (${esc(payment.error)}).`,
        { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] }
      );
    }

    return tgEdit(
      chatId,
      messageId,
      `👑 <b>Оплата Telegram Premium</b>\n\nНомер: <code>${orderId}</code>\nСрок: <b>${plan.months} мес.</b>\nСумма: <b>${plan.rub} ₽</b>\nСпособ: <b>${METHODS[method]}</b>`,
      {
        inline_keyboard: [
          [{ text: `🔗 Перейти к оплате (${METHODS[method]})`, url: payment.payUrl }],
          [{ text: "⬅️ В меню", callback_data: "back_main" }],
        ],
      }
    );
  }

  if (data.startsWith("methods_")) {
    const pkg = PACKAGES[Number(data.slice(8))];
    if (!pkg) return;
    return tgEdit(chatId, messageId, `Способ оплаты для <b>${pkg.stars} 🌟</b> (${pkg.rub} ₽):`, {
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
      description: `Покупка ${pkg.stars} звёзд`,
      metadata: { tg_id: tgId, stars: pkg.stars, method, kind: "stars" },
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
      `💳 <b>Оплата заказа</b>\n\nНомер: <code>${orderId}</code>\nПакет: <b>${pkg.stars} 🌟</b>\nСумма: <b>${pkg.rub} ₽</b>\nСпособ: <b>${METHODS[method]}</b>\n\nНажмите кнопку ниже, чтобы перейти на страницу оплаты. После оплаты звёзды зачислятся автоматически.`,
      {
        inline_keyboard: [
          [{ text: `🔗 Перейти к оплате (${METHODS[method]})`, url: payment.payUrl }],
          [{ text: "⬅️ В меню", callback_data: "back_main" }],
        ],
      }
    );
  }

  if (data === "menu_sell") {
    const kb = buildPackageKeyboard("sell");
    const text = "⭐️ <b>Выберите пакет для продажи</b> (100 🌟 = 108 ₽):";
    if (cq.message.photo) return tgSend(chatId, text, kb);
    return tgEdit(chatId, messageId, text, kb);
  }

  if (data.startsWith("sell_")) {
    const pkg = PACKAGES[Number(data.slice(5))];
    if (!pkg) return;
    if (user.balance < pkg.stars) {
      return tgEdit(chatId, messageId, `❌ Недостаточно звёзд. Баланс: <b>${user.balance} 🌟</b>.`, {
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

    return tgEdit(chatId, messageId, `✅ Заявка <code>${orderId}</code> создана.`, {
      inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]],
    });
  }

  if (data === "menu_withdraw") {
    const kb = {
      inline_keyboard: [
        [{ text: "🌟 Вывести 100", callback_data: "wd_100" }],
        [{ text: "🌟 Вывести 250", callback_data: "wd_250" }],
        [{ text: "🌟 Вывести 500", callback_data: "wd_500" }],
        [{ text: "⬅️ В меню", callback_data: "back_main" }],
      ],
    };
    const text = `🌟 <b>Вывод звёзд</b>\nВаш баланс: <b>${user.balance} 🌟</b>\nВыберите сумму:`;
    if (cq.message.photo) return tgSend(chatId, text, kb);
    return tgEdit(chatId, messageId, text, kb);
  }

  if (data.startsWith("wd_")) {
    const amount = Number(data.slice(3));
    if (!Number.isInteger(amount) || amount <= 0) return;
    if (user.balance < amount) {
      return tgEdit(chatId, messageId, `❌ Недостаточно звёзд. Баланс: <b>${user.balance} 🌟</b>.`, {
        inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "menu_withdraw" }]],
      });
    }

    const wdId = `wd_${tgId}_${Date.now()}`;
    user.balance -= amount;
    await kvSet(db, `user:${tgId}`, user);
    await kvSet(db, `order:${wdId}`, {
      id: wdId,
      tg_id: tgId,
      type: "withdraw",
      stars: amount,
      status: "pending",
      created_at: new Date().toISOString(),
    });
    await pushTx(db, tgId, -amount, `Вывод (${wdId})`);

    return tgEdit(
      chatId,
      messageId,
      `✅ Заявка на вывод <b>${amount} 🌟</b> создана.\nНомер: <code>${wdId}</code>`,
      { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] }
    );
  }

  if (data === "menu_send") {
    const kb = { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] };
    const text = "📤 Отправьте: <code>/send ID_ПОЛУЧАТЕЛЯ 100</code>";
    if (cq.message.photo) return tgSend(chatId, text, kb);
    return tgEdit(chatId, messageId, text, kb);
  }

  if (data === "menu_profile") {
    const ref = BOT_USERNAME ? `\nРеф: https://t.me/${BOT_USERNAME}?start=${tgId}` : "";
    const kb = { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] };
    const text = `👤 ID: <code>${tgId}</code>\nБаланс: <b>${user.balance} 🌟</b>\nРефералов: <b>${user.referrals_count || 0}</b> (+${REFERRAL_BONUS_STARS} 🌟 за каждого)${ref}`;
    if (cq.message.photo) return tgSend(chatId, text, kb);
    return tgEdit(chatId, messageId, text, kb);
  }

  if (data === "menu_history") {
    const txs = (await kvGet(db, `tx:${tgId}`, [])).slice(0, 10);
    const lines = txs.length
      ? txs.map((t) => `• ${t.delta > 0 ? "+" : ""}${t.delta} 🌟 — ${esc(t.details)}`).join("\n")
      : "Пока пусто.";
    const kb = { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] };
    const text = `📜 <b>История</b>\n\n${lines}`;
    if (cq.message.photo) return tgSend(chatId, text, kb);
    return tgEdit(chatId, messageId, text, kb);
  }

  if (data === "menu_support") {
    const kb = { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "back_main" }]] };
    const text = "🛟 Напишите сообщение следующим сообщением.";
    if (cq.message.photo) return tgSend(chatId, text, kb);
    return tgEdit(chatId, messageId, text, kb);
  }
}

async function handleBankWebhook(request, env) {
  const raw = await request.text();
  const sig = request.headers.get("X-Webhook-Signature") || "";

  if (BANK_WEBHOOK_SECRET && sig && !(await verifyHmac(raw, sig, BANK_WEBHOOK_SECRET))) {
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

  if (order.type === "premium") {
    await tgSend(
      order.tg_id,
      `👑 Оплата подтверждена! Telegram Premium на <b>${order.months} мес.</b> оформлен (${source}).`
    );
    return `Подтверждён ${orderId}`;
  }

  const u = await getUser(db, order.tg_id);
  u.balance += order.stars;
  await kvSet(db, `user:${order.tg_id}`, u);
  await pushTx(db, order.tg_id, order.stars, `Покупка ${order.stars} 🌟 (${source})`);

  await tgSend(order.tg_id, `✅ Оплата подтверждена! На баланс начислено <b>${order.stars} 🌟</b>.`);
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
  fetch(`${TELEGRAM_API_BASE}/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  });

function tgSendWelcomePhoto(chatId, caption, replyMarkup = null) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("photo", new Blob([welcomePhoto], { type: "image/jpeg" }), "IMG_20270101_235819_548.jpg");
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  if (replyMarkup) {
    form.append("reply_markup", JSON.stringify(replyMarkup));
  }
  return fetch(`${TELEGRAM_API_BASE}/bot${BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form,
  });
}

const tgEdit = (chatId, messageId, text, replyMarkup = null) =>
  fetch(`${TELEGRAM_API_BASE}/bot${BOT_TOKEN}/editMessageText`, {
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
  fetch(`${TELEGRAM_API_BASE}/bot${BOT_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: id }),
  });

const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
