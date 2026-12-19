"use strict";
/**
 * sw.js — TIDEREAD（Web版）の Service Worker：オフライン対応
 *
 * 役割は次の2点に限る（offline-support-2026-12-09.md）：
 *  1. アプリシェル（index.html / manifest / icons）をキャッシュし、
 *     オフラインでも画面が開けるようにする。HTML は network-first：
 *     オンライン時は必ず最新を取りに行き、成功したらキャッシュも
 *     更新する。キャッシュを返すのは取得に失敗したときだけなので、
 *     古い版が残り続けることはない。
 *  2. 海況・天気データ（Open-Meteo 系の取得レスポンス）をキャッシュし、
 *     オフライン時は最後に取得できたデータを返す
 *     （stale-while-revalidate：キャッシュがあれば即返し、裏で更新）。
 *
 * スコープはこのファイルの置き場所（/v2/）配下。ただし fetch の
 * 介入は上記の対象だけに限定し、それ以外のリクエスト（radar/ や
 * drift/ のページ・素材、フォント等）には一切 respondWith しない
 * （＝ブラウザの通常動作のまま）。
 *
 * 気象庁アメダスの map JSON は対象外：1回の読み込みで48ファイルに
 * 達し、1ファイルが全国分で大きいため。オフライン時はアメダス実測の
 * 上書きだけが効かなくなる（モデル値で表示は継続する）。
 *
 * 更新方式：新しい SW が入っても自動では skipWaiting せず待機させ、
 * 画面下部の更新バーから利用者操作で SKIP_WAITING メッセージを
 * 受け取ったときだけ skipWaiting() で安全に切り替える。
 * キャッシュ名にバージョンを持たせ、旧版のキャッシュは activate で掃除する。
 * sw.js 自体を変更したら VERSION を上げること。
 */
const VERSION = "v2";
const SHELL_CACHE = "tideread-shell-" + VERSION;
const DATA_CACHE = "tideread-data-" + VERSION;
const KEEP_CACHES = [SHELL_CACHE, DATA_CACHE];

/* プリキャッシュするシェル素材（SW の URL からの相対） */
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
];

/* データキャッシュの対象ホスト（ui-main.js の LOADER が叩く先） */
const DATA_HOSTS = [
  "marine-api.open-meteo.com",
  "api.open-meteo.com",
  "historical-forecast-api.open-meteo.com",
  "archive-api.open-meteo.com",
];
/* データキャッシュの上限件数。1回の全取得は約27リクエストなので、
 * 日付が変わった新旧2セット分を概ね収められる数にする */
const DATA_CACHE_LIMIT = 64;
/* ナビゲーションの network-first で、回線が詰まっているときに
 * キャッシュへ切り替えるまでの待ち時間（ms） */
const NAV_TIMEOUT_MS = 5000;

const SCOPE_PATH = new URL(self.registration.scope).pathname; // 例: "/v2/"

function isShellNavigation(url) {
  return url.origin === self.location.origin &&
    (url.pathname === SCOPE_PATH || url.pathname === SCOPE_PATH + "index.html");
}
function isShellAsset(url) {
  if (url.origin !== self.location.origin) return false;
  return url.pathname === SCOPE_PATH + "manifest.webmanifest" ||
    url.pathname.startsWith(SCOPE_PATH + "icons/");
}
function isDataRequest(url) {
  return DATA_HOSTS.indexOf(url.hostname) !== -1;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // 1つ失敗しても install 全体は成立させる（残りは初回表示時に足される）
    await Promise.all(SHELL_ASSETS.map(async (u) => {
      try {
        const res = await fetch(u);
        if (res && res.ok) await cache.put(u, res);
      } catch (e) { /* オフライン等では無理に作らない */ }
    }));
  })());
});

self.addEventListener("message", (event) => {
  if (event && event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter((n) => n.indexOf("tideread-") === 0 && KEEP_CACHES.indexOf(n) === -1)
      .map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

/* ナビゲーション：network-first（タイムアウト付き）。
 * オンライン時は常に最新の HTML を返し、キャッシュも更新する。
 * 取得できない／詰まっているときだけキャッシュのシェルを返す。 */
function handleNavigation(event) {
  const request = event.request;
  const network = fetch(request).then((res) => {
    if (res && res.ok) {
      const forIndex = res.clone();
      const forRoot = res.clone();
      event.waitUntil(caches.open(SHELL_CACHE)
        .then(async (cache) => {
          await cache.put("./index.html", forIndex);
          await cache.put("./", forRoot);
        })
        .catch(() => {}));
    }
    return res;
  });
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  event.respondWith((async () => {
    let first = null;
    try { first = await Promise.race([network, timeout]); } catch (e) { first = null; }
    if (first) return first;
    const cache = await caches.open(SHELL_CACHE);
    const cached = (await cache.match(request, { ignoreSearch: true })) ||
      (await cache.match("./index.html")) || (await cache.match("./"));
    if (cached) {
      network.catch(() => {}); // 裏で走らせた取得の失敗は捨てる
      return cached;
    }
    return network; // キャッシュも無い（初回オフライン等）→ 取得結果に委ねる
  })());
}

/* stale-while-revalidate：キャッシュがあれば即返し、裏で取り直して
 * キャッシュを更新する。キャッシュが無ければ取得結果を返す
 * （失敗すればそのまま失敗し、画面側の既存のエラー処理に委ねる）。 */
function handleSwr(event, cacheName, trim) {
  const request = event.request;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(request);
    const network = fetch(request).then(async (res) => {
      if (res && res.ok) {
        await cache.put(request, res.clone());
        if (trim) trimCache(cache);
      }
      return res;
    });
    if (cached) {
      event.waitUntil(network.catch(() => {}));
      return cached;
    }
    return network;
  })());
}

async function trimCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length <= DATA_CACHE_LIMIT) return;
    const excess = keys.slice(0, keys.length - DATA_CACHE_LIMIT);
    await Promise.all(excess.map((k) => cache.delete(k)));
  } catch (e) { /* 掃除の失敗は表示に影響させない */ }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (!request || request.method !== "GET") return; // 対象外は素通し
  let url;
  try { url = new URL(request.url); } catch (e) { return; }
  if (request.mode === "navigate") {
    if (isShellNavigation(url)) handleNavigation(event);
    return; // radar/ drift/ 等のナビゲーションには介入しない
  }
  if (isShellAsset(url)) { handleSwr(event, SHELL_CACHE, false); return; }
  if (isDataRequest(url)) { handleSwr(event, DATA_CACHE, true); return; }
  // それ以外（フォント・タイル・他オリジン等）は素通し
});
