"use strict";

const express = require("express");
const axios = require("axios");
const cheerio = require("cheerio");
const sharp = require("sharp");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

const app = express();

const PORT = process.env.PORT || 3000;

const CHANNEL = "LoyaltySwift";

// Проверка каждые 5 минут
const CHECK_INTERVAL = 5 * 60 * 1000;

// Начальная дата
const START_DATE = "2026-08-22";

// Если state.json отсутствует
const DEFAULT_LAST_POST_ID = 1340;

// ============================================================
// RENDER / LINUX
// ============================================================

const TESSERACT =
    process.env.TESSERACT_PATH || "tesseract";

const DATA_DIR =
    process.env.DATA_DIR || path.join(__dirname, "data");

// Создаём директорию данных
fs.mkdirSync(
    DATA_DIR,
    {
        recursive: true
    }
);

// Файлы
const STATE_FILE =
    path.join(
        DATA_DIR,
        "state.json"
    );

const RATES_FILE =
    path.join(
        DATA_DIR,
        "rates.json"
    );

const TEMP_DIR =
    path.join(
        DATA_DIR,
        "ocr-temp"
    );


// ============================================================
// EXPRESS
// ============================================================

app.use(
    express.json()
);

app.use(
    express.static(
        path.join(
            __dirname,
            "public"
        )
    )
);


// ============================================================
// STATE
// ============================================================

let state = {
    lastPostId: DEFAULT_LAST_POST_ID,
    lastPostDate: null,
    updatedAt: null
};

let ratesData = null;

let isChecking = false;


// ============================================================
// ЛОГ
// ============================================================

function log(...args) {

    console.log(
        `[${new Date().toISOString()}]`,
        ...args
    );
}


// ============================================================
// СОСТОЯНИЕ
// ============================================================

function loadState() {

    if (!fs.existsSync(STATE_FILE)) {

        log("state.json не найден.");

        log(
            `Начинаем с поста ${DEFAULT_LAST_POST_ID}`
        );

        return;
    }

    try {

        const raw =
            fs.readFileSync(
                STATE_FILE,
                "utf8"
            );

        state =
            JSON.parse(raw);

        if (
            !state.lastPostId ||
            !Number.isFinite(
                Number(state.lastPostId)
            )
        ) {

            throw new Error(
                "Некорректный lastPostId"
            );
        }

        state.lastPostId =
            Number(
                state.lastPostId
            );

        log(
            `Состояние загружено. Последний пост: ${state.lastPostId}`
        );

    } catch (error) {

        log(
            `⚠️ Ошибка загрузки state.json: ${error.message}`
        );

        log(
            `Используем пост ${DEFAULT_LAST_POST_ID}`
        );

        state = {
            lastPostId: DEFAULT_LAST_POST_ID,
            lastPostDate: null,
            updatedAt: null
        };
    }
}


function saveState() {

    try {

        fs.writeFileSync(
            STATE_FILE,
            JSON.stringify(
                state,
                null,
                2
            ),
            "utf8"
        );

        log(
            `💾 Состояние сохранено. Последний пост: ${state.lastPostId}`
        );

    } catch (error) {

        log(
            `❌ Ошибка сохранения state.json: ${error.message}`
        );
    }
}


// ============================================================
// КУРСЫ
// ============================================================

function loadRates() {

    if (!fs.existsSync(RATES_FILE)) {

        log(
            "rates.json пока не найден."
        );

        return;
    }

    try {

        const raw =
            fs.readFileSync(
                RATES_FILE,
                "utf8"
            );

        ratesData =
            JSON.parse(raw);

        log(
            `💰 Курсы загружены из rates.json. Пост #${ratesData.postId}`
        );

    } catch (error) {

        log(
            `⚠️ Ошибка загрузки rates.json: ${error.message}`
        );

        ratesData = null;
    }
}


function saveRates(data) {

    try {

        ratesData =
            data;

        fs.writeFileSync(
            RATES_FILE,
            JSON.stringify(
                data,
                null,
                2
            ),
            "utf8"
        );

        log(
            "💰 rates.json обновлён."
        );

    } catch (error) {

        log(
            `❌ Ошибка сохранения rates.json: ${error.message}`
        );
    }
}


// ============================================================
// TELEGRAM
// ============================================================

async function fetchTelegram() {

    const url =
        `https://t.me/s/${CHANNEL}?_=${Date.now()}`;

    log(
        `🌐 Открываем: ${url}`
    );

    const response =
        await axios.get(
            url,
            {
                timeout: 30000,

                maxRedirects: 10,

                headers: {

                    "User-Agent":
                        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",

                    "Accept":
                        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",

                    "Accept-Language":
                        "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",

                    "Cache-Control":
                        "no-cache",

                    "Pragma":
                        "no-cache",

                    "Upgrade-Insecure-Requests":
                        "1"
                }
            }
        );

    log(
        `HTTP: ${response.status}`
    );

    return response.data;
}


// ============================================================
// ПОСТЫ
// ============================================================

function parsePosts(html) {

    const $ =
        cheerio.load(html);

    const posts = [];

    $(".tgme_widget_message").each(
        (_, element) => {

            const item =
                $(element);

            const dataPost =
                item.attr(
                    "data-post"
                );

            if (!dataPost) {
                return;
            }

            const parts =
                dataPost.split("/");

            if (
                parts.length < 2
            ) {
                return;
            }

            const id =
                Number(
                    parts[1]
                );

            if (
                !Number.isFinite(id)
            ) {
                return;
            }

            const time =
                item.find(
                    "time"
                ).first();

            const datetime =
                time.attr(
                    "datetime"
                ) || null;

            const text =
                item.find(
                    ".tgme_widget_message_text"
                )
                    .text()
                    .trim();

            let imageUrl = null;

            const photo =
                item.find(
                    ".tgme_widget_message_photo_wrap"
                ).first();

            if (
                photo.length
            ) {

                const style =
                    photo.attr("style") ||
                    "";

                const match =
                    style.match(
                        /background-image\s*:\s*url\((['"]?)(.*?)\1\)/i
                    );

                if (match) {

                    imageUrl =
                        match[2]
                            .replace(
                                /&amp;/g,
                                "&"
                            );
                }
            }

            posts.push({

                id,

                datetime,

                text,

                imageUrl,

                url:
                    `https://t.me/${CHANNEL}/${id}`
            });
        }
    );

    posts.sort(
        (a, b) =>
            a.id - b.id
    );

    return posts;
}


// ============================================================
// СКАЧИВАНИЕ КАРТИНКИ
// ============================================================

async function downloadImage(url) {

    if (!url) {

        throw new Error(
            "URL картинки отсутствует"
        );
    }

    log(
        `📥 Скачиваем картинку: ${url}`
    );

    const attempts = 3;

    let lastError = null;

    for (
        let attempt = 1;
        attempt <= attempts;
        attempt++
    ) {

        try {

            log(
                `📥 Попытка скачивания ${attempt}/${attempts}...`
            );

            const response =
                await axios.get(
                    url,
                    {

                        responseType:
                            "arraybuffer",

                        timeout:
                            120000,

                        maxRedirects:
                            10,

                        maxContentLength:
                            50 * 1024 * 1024,

                        maxBodyLength:
                            50 * 1024 * 1024,

                        headers: {

                            "User-Agent":
                                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",

                            "Accept":
                                "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",

                            "Accept-Language":
                                "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",

                            "Referer":
                                `https://t.me/s/${CHANNEL}`,

                            "Cache-Control":
                                "no-cache",

                            "Pragma":
                                "no-cache"
                        }
                    }
                );

            log(
                `📡 HTTP картинки: ${response.status}`
            );

            if (
                response.status !== 200
            ) {

                throw new Error(
                    `HTTP ${response.status}`
                );
            }

            const buffer =
                Buffer.from(
                    response.data
                );

            if (
                !buffer.length
            ) {

                throw new Error(
                    "Telegram вернул пустую картинку"
                );
            }

            log(
                `✅ Картинка скачана: ${buffer.length} bytes`
            );

            return buffer;

        } catch (error) {

            lastError =
                error;

            log(
                `⚠️ Ошибка скачивания, попытка ${attempt}/${attempts}: ${error.message}`
            );

            if (
                attempt < attempts
            ) {

                await new Promise(
                    resolve =>
                        setTimeout(
                            resolve,
                            3000
                        )
                );
            }
        }
    }

    throw new Error(
        `Не удалось скачать картинку после ${attempts} попыток: ${
            lastError
                ? lastError.message
                : "неизвестная ошибка"
        }`
    );
}


// ============================================================
// ПОДГОТОВКА КАРТИНКИ
// ============================================================

async function prepareImage(
    buffer,
    mode = 1
) {

    log(
        `🖼 Подготавливаем картинку для OCR, режим ${mode}...`
    );

    let image =
        sharp(buffer)
            .rotate();

    if (
        mode === 1
    ) {

        return await image
            .resize({
                width: 2600,
                withoutEnlargement: false
            })
            .grayscale()
            .normalize()
            .sharpen()
            .png()
            .toBuffer();
    }

    if (
        mode === 2
    ) {

        return await image
            .resize({
                width: 3000,
                withoutEnlargement: false
            })
            .grayscale()
            .linear(
                1.5,
                -40
            )
            .sharpen({
                sigma: 2
            })
            .png()
            .toBuffer();
    }

    return await image
        .resize({
            width: 2400,
            withoutEnlargement: false
        })
        .grayscale()
        .normalize()
        .png()
        .toBuffer();
}


// ============================================================
// TESSERACT
// ============================================================

async function runTesseract(
    buffer,
    psm
) {

    fs.mkdirSync(
        TEMP_DIR,
        {
            recursive: true
        }
    );

    const id =
        `${Date.now()}-${Math.random()
            .toString(36)
            .slice(2)}`;

    const input =
        path.join(
            TEMP_DIR,
            `image-${id}.png`
        );

    const output =
        path.join(
            TEMP_DIR,
            `result-${id}`
        );

    fs.writeFileSync(
        input,
        buffer
    );

    try {

        log(
            `🧠 Tesseract OCR --psm ${psm}...`
        );

        const {
            stderr
        } =
            await execFileAsync(
                TESSERACT,
                [
                    input,
                    output,
                    "-l",
                    "rus+eng",
                    "--psm",
                    String(psm)
                ],
                {
                    windowsHide: true,
                    timeout: 120000
                }
            );

        if (
            stderr
        ) {

            const clean =
                stderr.trim();

            if (
                clean
            ) {

                log(
                    `Tesseract: ${clean}`
                );
            }
        }

        const txtFile =
            `${output}.txt`;

        if (
            !fs.existsSync(
                txtFile
            )
        ) {

            throw new Error(
                "Tesseract не создал TXT"
            );
        }

        return fs.readFileSync(
            txtFile,
            "utf8"
        );

    } finally {

        for (
            const file of [
                input,
                `${output}.txt`
            ]
        ) {

            try {

                if (
                    fs.existsSync(file)
                ) {

                    fs.unlinkSync(file);
                }

            } catch {}
        }
    }
}


// ============================================================
// OCR
// ============================================================

async function runOCR(buffer) {

    log(
        "🧠 Запускаем локальный OCR..."
    );

    const results = [];

    const modes = [

        {
            imageMode: 1,
            psm: 6
        },

        {
            imageMode: 2,
            psm: 11
        },

        {
            imageMode: 3,
            psm: 4
        }
    ];

    for (
        const mode of modes
    ) {

        try {

            const prepared =
                await prepareImage(
                    buffer,
                    mode.imageMode
                );

            const text =
                await runTesseract(
                    prepared,
                    mode.psm
                );

            if (
                text &&
                text.trim()
            ) {

                const normalized =
                    normalizeText(
                        text
                    );

                log(
                    `✅ OCR режим ${mode.imageMode}: ${normalized.length} символов`
                );

                results.push({

                    mode:
                        mode.imageMode,

                    text:
                        normalized
                });
            }

        } catch (error) {

            log(
                `⚠️ OCR режим ${mode.imageMode}: ${error.message}`
            );
        }
    }

    if (
        !results.length
    ) {

        throw new Error(
            "OCR не вернул ни одного результата"
        );
    }

    return results;
}


// ============================================================
// НОРМАЛИЗАЦИЯ OCR
// ============================================================

function normalizeText(text) {

    return String(text || "")

        .replace(/\r/g, "\n")

        .replace(/[–—−]/g, "-")

        .replace(/\u00A0/g, " ")

        .replace(
            /\bU5D\b/gi,
            "USD"
        )

        .replace(
            /\bUSO\b/gi,
            "USD"
        )

        .replace(
            /\bU5O\b/gi,
            "USD"
        )

        .replace(
            /\bU\$D\b/gi,
            "USD"
        )

        .replace(
            /\bJpY\b/gi,
            "JPY"
        )

        .replace(
            /\bJPV\b/gi,
            "JPY"
        )

        .replace(
            /\bJY\b/gi,
            "JPY"
        )

        .replace(
            /АЕD/gi,
            "AED"
        )

        .replace(
            /AЕD/gi,
            "AED"
        )

        .replace(
            /\bAEO\b/gi,
            "AED"
        )

        .replace(
            /\bKRVV\b/gi,
            "KRW"
        )

        .replace(
            /\bKRV\b/gi,
            "KRW"
        )

        .replace(
            /\bKRO\b/gi,
            "KRW"
        )

        .replace(
            /\bTH8\b/gi,
            "THB"
        )

        .replace(
            /\bTHВ\b/gi,
            "THB"
        )

        .replace(
            /\b1eNy\b/gi,
            "CNY"
        )

        .replace(
            /\beNy\b/gi,
            "CNY"
        )

        .replace(
            /\bENY\b/g,
            "CNY"
        )

        .replace(
            /\bCN[YV]\b/gi,
            "CNY"
        )

        .replace(
            /\b0SD\b/gi,
            "USD"
        )

        .replace(
            /\bU0D\b/gi,
            "USD"
        );
}


// ============================================================
// ЧИСЛО
// ============================================================

function number(value) {

    if (
        value === undefined ||
        value === null
    ) {

        return null;
    }

    const cleaned =
        String(value)
            .replace(",", ".")
            .replace(/\s/g, "")
            .replace(/[^\d.]/g, "");

    const n =
        Number(cleaned);

    return Number.isFinite(n)
        ? n
        : null;
}


// ============================================================
// ПОИСК ЧИСЛА
// ============================================================

function findValues(
    text,
    currency,
    min,
    max
) {

    const values = [];

    const regex =
        new RegExp(
            `(?:1|1000|100)?\\s*${currency}\\s*(?:=|:|-)?\\s*(\\d+(?:[.,]\\d+)?)`,
            "gi"
        );

    let match;

    while (
        (match =
            regex.exec(text))
    ) {

        const value =
            number(
                match[1]
            );

        if (
            value !== null &&
            value >= min &&
            value <= max
        ) {

            values.push(
                Math.round(
                    value * 100
                ) / 100
            );
        }
    }

    return values;
}


// ============================================================
// ИЗВЛЕЧЕНИЕ КУРСОВ
// ============================================================

function extractRatesFromText(rawText) {

    const text =
        normalizeText(
            rawText
        );

    const rates = {

        USD: null,
        USD_IDUBID: null,

        JPY_SWIFT: null,
        JPY_INTERNAL: null,

        JPY_AFA_CASH: null,
        JPY_AFA_QR: null,

        KRW: null,
        AED: null,
        CNY: null,
        THB: null
    };


    const usd =
        findValues(
            text,
            "USD",
            50,
            150
        );

    if (
        usd.length >= 1
    ) {

        rates.USD =
            usd[0];
    }

    if (
        usd.length >= 2
    ) {

        rates.USD_IDUBID =
            usd[1];
    }


    const idubid =
        text.match(
            /IDUBID[\s\S]{0,200}/i
        );

    if (
        idubid
    ) {

        const m =
            idubid[0].match(
                /(?:USD|1)\s*(?:=|:|-)?\s*(\d+(?:[.,]\d+)?)/i
            );

        if (
            m
        ) {

            const value =
                number(
                    m[1]
                );

            if (
                value >= 50 &&
                value <= 150
            ) {

                rates.USD_IDUBID =
                    Math.round(
                        value * 100
                    ) / 100;
            }
        }
    }


    const krw =
        findValues(
            text,
            "KRW",
            10,
            100
        );

    if (
        krw.length
    ) {

        rates.KRW =
            krw[0];
    }


    const aed =
        findValues(
            text,
            "AED",
            5,
            50
        );

    if (
        aed.length
    ) {

        rates.AED =
            aed[0];
    }


    const cny =
        findValues(
            text,
            "CNY",
            1,
            100
        );

    if (
        cny.length
    ) {

        let value =
            cny[0];

        if (
            value > 30
        ) {

            value =
                value / 100;
        }

        if (
            value >= 1 &&
            value <= 30
        ) {

            rates.CNY =
                Math.round(
                    value * 100
                ) / 100;
        }
    }


    const thb =
        findValues(
            text,
            "THB",
            0.1,
            10
        );

    if (
        thb.length
    ) {

        rates.THB =
            thb[0];
    }


    const jpy100 = [];

    const jpy100Regex =
        /100\s*JPY\s*(?:=|:|-)?\s*(\d+(?:[.,]\d+)?)/gi;

    let match;

    while (
        (match =
            jpy100Regex.exec(text))
    ) {

        const value =
            number(
                match[1]
            );

        if (
            value !== null &&
            value >= 10 &&
            value <= 100
        ) {

            jpy100.push(
                Math.round(
                    value * 100
                ) / 100
            );
        }
    }


    const uniqueJPY =
        [
            ...new Set(
                jpy100
            )
        ];


    if (
        uniqueJPY.length >= 1
    ) {

        rates.JPY_SWIFT =
            uniqueJPY[0];
    }


    if (
        uniqueJPY.length >= 2
    ) {

        rates.JPY_INTERNAL =
            uniqueJPY[1];

    } else if (
        uniqueJPY.length === 1
    ) {

        rates.JPY_INTERNAL =
            uniqueJPY[0];
    }


    const afaCash =
        text.match(
            /(?:AFA|CASH)[\s\S]{0,100}?(\d+(?:[.,]\d+)?)/i
        );

    const afaQR =
        text.match(
            /(?:QR)[\s\S]{0,100}?(\d+(?:[.,]\d+)?)/i
        );


    if (
        afaCash
    ) {

        const value =
            number(
                afaCash[1]
            );

        if (
            value !== null &&
            value >= 10 &&
            value <= 100
        ) {

            rates.JPY_AFA_CASH =
                Math.round(
                    value * 100
                ) / 100;
        }
    }


    if (
        afaQR
    ) {

        const value =
            number(
                afaQR[1]
            );

        if (
            value !== null &&
            value >= 10 &&
            value <= 100
        ) {

            rates.JPY_AFA_QR =
                Math.round(
                    value * 100
                ) / 100;
        }
    }


    if (
        rates.JPY_AFA_CASH !== null &&
        rates.JPY_AFA_QR === null
    ) {

        rates.JPY_AFA_QR =
            rates.JPY_AFA_CASH;
    }


    return rates;
}


// ============================================================
// COUNT
// ============================================================

function countRates(rates) {

    return Object.values(
        rates
    )
        .filter(
            value =>
                value !== null &&
                Number.isFinite(value)
        )
        .length;
}


// ============================================================
// COMPARE
// ============================================================

function compareRates(a, b) {

    let same = 0;

    for (
        const key of Object.keys(a)
    ) {

        if (
            a[key] !== null &&
            b[key] !== null &&
            a[key] === b[key]
        ) {

            same++;
        }
    }

    return same;
}


// ============================================================
// BEST OCR
// ============================================================

function extractRates(
    ocrResults
) {

    log("");

    log(
        "========== OCR РЕЗУЛЬТАТЫ =========="
    );

    const candidates =
        ocrResults.map(
            item => {

                const rates =
                    extractRatesFromText(
                        item.text
                    );

                const count =
                    countRates(
                        rates
                    );

                log(
                    `OCR режим ${item.mode}: найдено ${count}/10`
                );

                console.log(
                    `OCR ${item.mode}:`,
                    JSON.stringify(
                        rates,
                        null,
                        2
                    )
                );

                return {

                    mode:
                        item.mode,

                    text:
                        item.text,

                    rates,

                    count,

                    consensus: 0
                };
            }
        );


    for (
        const candidate of candidates
    ) {

        for (
            const other of candidates
        ) {

            if (
                candidate === other
            ) {
                continue;
            }

            candidate.consensus +=
                compareRates(
                    candidate.rates,
                    other.rates
                );
        }
    }


    candidates.sort(
        (a, b) => {

            if (
                b.consensus !==
                a.consensus
            ) {

                return (
                    b.consensus -
                    a.consensus
                );
            }

            return (
                b.count -
                a.count
            );
        }
    );


    const best =
        candidates[0];


    if (
        !best
    ) {

        throw new Error(
            "Не удалось выбрать OCR результат"
        );
    }


    log("");

    log(
        `🏆 Выбран OCR режим: ${best.mode}`
    );

    log(
        `📊 Курсов: ${best.count}/10`
    );

    log(
        `🤝 Совпадений с другими OCR: ${best.consensus}`
    );

    log("");

    log(
        "========== ВЫБРАННЫЕ КУРСЫ =========="
    );

    console.log(
        JSON.stringify(
            best.rates,
            null,
            2
        )
    );

    log(
        "======================================"
    );


    return best.rates;
}


// ============================================================
// VALIDATE
// ============================================================

function validateRates(rates) {

    const count =
        countRates(rates);

    log(
        `📊 Распознано курсов: ${count}/10`
    );


    const important = [

        "USD",
        "USD_IDUBID",
        "JPY_SWIFT",
        "JPY_INTERNAL",
        "KRW",
        "AED",
        "THB"
    ];


    const found =
        important.filter(
            key =>
                rates[key] !== null &&
                Number.isFinite(
                    rates[key]
                )
        );


    log(
        `📊 Основных курсов: ${found.length}/${important.length}`
    );


    if (
        found.length < 5
    ) {

        log(
            "❌ Недостаточно курсов."
        );

        log(
            `Найдено: ${
                found.join(", ") ||
                "ничего"
            }`
        );

        return false;
    }


    const ranges = {

        USD: [50, 150],

        USD_IDUBID: [50, 150],

        KRW: [10, 100],

        AED: [5, 50],

        CNY: [1, 30],

        THB: [0.1, 10],

        JPY_SWIFT: [10, 100],

        JPY_INTERNAL: [10, 100]
    };


    for (
        const [
            key,
            range
        ] of Object.entries(ranges)
    ) {

        const value =
            rates[key];

        if (
            value === null
        ) {
            continue;
        }

        if (
            value < range[0] ||
            value > range[1]
        ) {

            log(
                `❌ Подозрительный ${key}: ${value}`
            );

            return false;
        }
    }


    log(
        "✅ Курсы прошли проверку."
    );

    return true;
}


// ============================================================
// PROCESS POST
// ============================================================

async function processPost(post) {

    log("");

    log(
        "------------------------------------------"
    );

    log(
        `🆕 НОВЫЙ ПОСТ #${post.id}`
    );

    log(
        `📅 Дата: ${post.datetime}`
    );

    log(
        `🔗 ${post.url}`
    );

    log(
        `📸 Картинка: ${
            post.imageUrl
                ? "ДА"
                : "НЕТ"
        }`
    );

    if (
        post.text
    ) {

        log(
            `📝 Текст: ${post.text}`
        );
    }


    if (
        !post.imageUrl
    ) {

        log(
            "⚠️ У поста нет картинки."
        );

        return false;
    }


    try {

        const image =
            await downloadImage(
                post.imageUrl
            );

        const ocrResults =
            await runOCR(
                image
            );

        const rates =
            extractRates(
                ocrResults
            );


        if (
            !validateRates(
                rates
            )
        ) {

            log(
                "❌ Курсы не прошли проверку."
            );

            return false;
        }


        // ====================================================
        // ЗАЩИТА ОТ РЕЗКИХ ИЗМЕНЕНИЙ
        // ====================================================

        if (
            ratesData &&
            ratesData.rates
        ) {

            const previous =
                ratesData.rates;

            const importantKeys = [

                "USD",
                "USD_IDUBID",
                "JPY_SWIFT",
                "KRW",
                "AED",
                "CNY",
                "THB"
            ];

            let suspiciousChanges = 0;


            for (
                const key of importantKeys
            ) {

                const oldValue =
                    previous[key];

                const newValue =
                    rates[key];


                if (
                    oldValue === null ||
                    oldValue === undefined ||
                    newValue === null ||
                    newValue === undefined
                ) {

                    continue;
                }


                const oldNumber =
                    Number(oldValue);

                const newNumber =
                    Number(newValue);


                if (
                    !Number.isFinite(oldNumber) ||
                    !Number.isFinite(newNumber) ||
                    oldNumber <= 0
                ) {

                    continue;
                }


                const change =
                    Math.abs(
                        newNumber -
                        oldNumber
                    ) /
                    oldNumber;


                if (
                    change > 0.20
                ) {

                    suspiciousChanges++;

                    log(
                        `⚠️ Большое изменение ${key}: ${oldNumber} → ${newNumber} (${Math.round(change * 100)}%)`
                    );
                }
            }


            if (
                suspiciousChanges >= 3
            ) {

                log(
                    "❌ Слишком много подозрительных изменений."
                );

                return false;
            }
        }


        const data = {

            success: true,

            postId:
                post.id,

            postUrl:
                post.url,

            postDate:
                post.datetime,

            updatedAt:
                new Date().toISOString(),

            rates
        };


        saveRates(
            data
        );


        log("");

        log(
            "🎉 КУРСЫ УСПЕШНО ОБНОВЛЕНЫ!"
        );


        return true;

    } catch (error) {

        log(
            `❌ Ошибка обработки поста #${post.id}: ${error.message}`
        );

        return false;
    }
}


// ============================================================
// TELEGRAM CHECK
// ============================================================

async function checkTelegram() {

    if (
        isChecking
    ) {

        log(
            "⏳ Предыдущая проверка ещё выполняется."
        );

        return;
    }


    isChecking = true;


    try {

        log("");

        log(
            "=========================================="
        );

        log(
            "🔄 ПРОВЕРКА TELEGRAM"
        );

        log(
            "=========================================="
        );

        log(
            `📢 Канал: @${CHANNEL}`
        );

        log(
            `📌 Последний обработанный ID: ${state.lastPostId}`
        );

        log(
            `📅 Начальная дата: ${START_DATE}`
        );


        const html =
            await fetchTelegram();


        const posts =
            parsePosts(
                html
            );


        log(
            `📊 Получено постов: ${posts.length}`
        );


        if (
            posts.length > 0
        ) {

            const latestPost =
                posts[
                    posts.length - 1
                ];

            log(
                `⬆️ Самый новый пост: #${latestPost.id}`
            );

            log(
                `📅 Дата: ${latestPost.datetime}`
            );
        }


        const newPosts =
            posts.filter(
                post =>
                    post.id >
                    state.lastPostId
            );


        newPosts.sort(
            (a, b) =>
                a.id - b.id
        );


        log(
            `🆕 Новых постов для обработки: ${newPosts.length}`
        );


        if (
            newPosts.length === 0
        ) {

            log(
                "ℹ️ Новых постов нет."
            );

            return;
        }


        for (
            const post of newPosts
        ) {

            if (
                post.datetime &&
                post.datetime.slice(0, 10) <
                START_DATE
            ) {

                state.lastPostId =
                    post.id;

                state.lastPostDate =
                    post.datetime;

                state.updatedAt =
                    new Date().toISOString();

                saveState();

                continue;
            }


            const success =
                await processPost(
                    post
                );


            if (
                !success
            ) {

                log("");

                log(
                    `⚠️ Пост #${post.id} не удалось обработать.`
                );

                log(
                    "🔁 ID НЕ сохраняем."
                );

                break;
            }


            state.lastPostId =
                post.id;

            state.lastPostDate =
                post.datetime;

            state.updatedAt =
                new Date().toISOString();

            saveState();


            log(
                `✅ Пост #${post.id} успешно обработан.`
            );
        }

    } catch (error) {

        log(
            `❌ Ошибка проверки Telegram: ${error.message}`
        );

    } finally {

        isChecking = false;
    }
}


// ============================================================
// API RATES
// ============================================================

app.get(
    "/api/rates",
    (req, res) => {

        if (
            !ratesData
        ) {

            return res
                .status(503)
                .json({

                    success: false,

                    error:
                        "Курсы пока не получены"
                });
        }


        res.json(
            ratesData
        );
    }
);


// ============================================================
// API STATUS
// ============================================================

app.get(
    "/api/status",
    (req, res) => {

        res.json({

            online: true,

            channel:
                CHANNEL,

            lastPostId:
                state.lastPostId,

            lastPostDate:
                state.lastPostDate,

            updatedAt:
                ratesData
                    ? ratesData.updatedAt
                    : null,

            ratesFound:
                ratesData
                    ? countRates(
                        ratesData.rates
                    )
                    : 0,

            checking:
                isChecking,

            platform:
                "Render",

            tesseract:
                TESSERACT,

            dataDir:
                DATA_DIR
        });
    }
);


// ============================================================
// РУЧНОЕ ОБНОВЛЕНИЕ
// ============================================================

app.get(
    "/api/refresh",
    async (req, res) => {

        checkTelegram();

        res.json({

            success: true,

            message:
                "Проверка Telegram запущена"
        });
    }
);


// ============================================================
// HEALTH
// ============================================================

app.get(
    "/health",
    (req, res) => {

        res.json({

            status:
                "ok",

            time:
                new Date().toISOString()
        });
    }
);


// ============================================================
// ГЛАВНАЯ
// ============================================================

app.get(
    "/",
    (req, res) => {

        res.send(`

<!DOCTYPE html>

<html lang="ru">

<head>

<meta charset="UTF-8">

<meta name="viewport"
content="width=device-width,initial-scale=1">

<title>LoyaltySwift Rates</title>

<style>

* {
    box-sizing: border-box;
}

body {

    margin: 0;

    min-height: 100vh;

    background:
        linear-gradient(
            135deg,
            #07141b,
            #0c222c
        );

    color: white;

    font-family:
        Arial,
        sans-serif;

    padding: 30px;
}

.card {

    max-width: 700px;

    margin: 40px auto;

    background:
        rgba(
            16,
            39,
            49,
            .95
        );

    border-radius: 20px;

    padding: 30px;

    box-shadow:
        0 20px 60px
        rgba(0,0,0,.35);
}

h1 {

    margin-top: 0;

    color: #55ddff;
}

.info {

    background: #173944;

    padding: 15px;

    border-radius: 12px;

    margin: 15px 0;
}

a {

    display: block;

    color: #fff;

    background: #173944;

    padding: 15px;

    margin: 10px 0;

    border-radius: 10px;

    text-decoration: none;

    transition: .2s;
}

a:hover {

    background: #20505e;

    transform:
        translateY(-1px);
}

.ok {

    color: #55ff99;
}

</style>

</head>

<body>

<div class="card">

<h1>
💰 LoyaltySwift Rates
</h1>

<div class="info">

<p>
📢 Канал:
<b>
@${CHANNEL}
</b>
</p>

<p>
📌 Последний Telegram пост:
<b>
${state.lastPostId}
</b>
</p>

<p>
🧠 OCR:
<b class="ok">
Tesseract
</b>
</p>

<p>
☁️ Сервер:
<b>
Render
</b>
</p>

</div>

<a href="/api/rates">
📊 API курсов
</a>

<a href="/api/status">
📡 Статус
</a>

<a href="/api/refresh">
🔄 Проверить Telegram сейчас
</a>

<a href="/health">
❤️ Health
</a>

</div>

</body>

</html>

        `);
    }
);


// ============================================================
// START
// ============================================================

loadState();

loadRates();


async function checkTesseract() {

    try {

        const {
            stdout,
            stderr
        } =
            await execFileAsync(
                TESSERACT,
                [
                    "--version"
                ],
                {
                    timeout: 30000
                }
            );

        const version =
            String(
                stdout || stderr
            )
                .split("\n")[0]
                .trim();

        log(
            `🧠 Tesseract найден: ${version}`
        );

    } catch (error) {

        log(
            "❌ Tesseract не найден!"
        );

        log(
            `Путь: ${TESSERACT}`
        );

        log(
            error.message
        );
    }
}


app.listen(
    PORT,
    "0.0.0.0",
    async () => {

        log("");

        log(
            "=========================================="
        );

        log(
            "🚀 LOYALTY SWIFT RATES"
        );

        log(
            "=========================================="
        );

        log(
            `📡 Порт: ${PORT}`
        );

        log(
            `📢 Канал: @${CHANNEL}`
        );

        log(
            `📅 Начальная дата: ${START_DATE}`
        );

        log(
            `📌 Последний пост: ${state.lastPostId}`
        );

        log(
            `⏱ Проверка каждые ${CHECK_INTERVAL / 60000} минут`
        );

        log(
            `🧠 Tesseract: ${TESSERACT}`
        );

        log(
            `💾 DATA_DIR: ${DATA_DIR}`
        );

        log(
            "=========================================="
        );


        await checkTesseract();


        // Проверяем сразу после запуска
        checkTelegram();


        // Потом каждые 5 минут
        setInterval(
            checkTelegram,
            CHECK_INTERVAL
        );
    }
);