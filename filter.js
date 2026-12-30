'use strict';
/* Sensitive-word masking (Lin 定案 2026-12-30): free text allowed, matched words -> ****
* Round-3 review patches: normalize before matching (fullwidth->halfwidth, strip
* separators/spaces, traditional/simplified variants in list), JA/KO seed words,
* diversion-intent patterns, reserved ID words.
* Known limits (disclosed): homophones/pinyin can still bypass; list is not semantic. */
const WORDS = [
// profanity zh (含簡繁與常見變體)
'幹你娘','干你娘','操你媽','操你','幹你','干你','肏你','你媽的','他媽的','他妈的','媽的','妈的','王八蛋','婊子','雞巴','鸡巴','屌','賤人','贱人','賤貨','去死','智障','白痴','腦殘','脑残','廢物','废物','人渣','畜生','狗娘養','狗娘养','婊','肏','幹','干你老母',
// profanity en
'fuck','shit','bitch','dick','pussy','whore','slut','nigger','nigga','faggot','porn','penis','vagina',
// politics / leaders / parties / sensitive events
'習近平','习近平','李克強','蔡英文','賴清德','赖清德','馬英九','马英九','韓國瑜','韩国瑜','柯文哲','共產黨','共产党','國民黨','国民党','民進黨','民进党','民眾黨','台獨','臺獨','台独','台灣獨立','臺灣獨立','台湾独立','武統','武统','光復香港','光复香港','時代革命','六四','天安門','天安门','法輪功','法轮功','疆獨','藏獨','港獨','港独','兩個中國','一邊一國','一边一国','打倒','政變','政变','暗殺','暗杀',
// gambling / ads / scams
'博彩','賭場','赌场','娛樂城','娱乐城','代儲','代储','儲值優惠','六合彩','簽賭','签赌','免費送錢','免费送钱','刷單','刷单','兼職日領','日領現金','威博','加賴','加我賴',
// ja seeds
'死ね','くそ','クソ','ばか','バカ','あほ','アホ','きもい','殺す','ころす','てめえ','ちくしょう','うざい','きえろ','カス','ゴミ','売国','売国奴',
// ko seeds
'씨발','시발','개새끼','병신','좆','미친놈','꺼져','죽어','새끼','엿먹어','바보','멍청이','쓰레기','존나','닥쳐',
];
const SORTED = [...new Set(WORDS)].sort((a, b) => b.length - a.length);
const URL_RE = /(https?:\/\/|www\.|\.com|\.tw\b|\.net|\.io|@|line\s*[:：]|微信|wechat|加我|私我|私訊我|私讯我|加賴|加我賴|搜尋我|搜我|tg\s*[:：]|ig\s*[:：])/i;
const RESERVED_ID = ['官方', '管理員', '管理员', '客服', '系統', '系统', 'GM', 'admin', 'Admin', 'ADMIN', '守護者', '守护者', '王者', '官方人員'];

function normalize(s) {
return String(s || '')
.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
.replace(/[\s·.。,，、;；:：\-_*~`'"/\\|()（）\[\]<>《》!?！？#＃$%％^&＆+＋=＝]/g, '')
.toLowerCase();
}
// Build normalized lookup: normalized word -> original length coverage is approximated
// by masking on the normalized string, then mapping back is complex; instead we mask
// by scanning the original text with separators ignored.
function mask(text) {
const src = String(text || '');
const norm = normalize(src);
// map normalized index -> original index
const map = [];
let n = '';
for (let i = 0; i < src.length; i++) {
const ch = normalize(src[i]);
for (const c of ch) { map.push(i); n += c;}
}
const hits = [];
for (const w of SORTED) {
const nw = normalize(w);
if (!nw) continue;
let idx = n.indexOf(nw);
while (idx!== -1) { hits.push([idx, idx + nw.length]); idx = n.indexOf(nw, idx + 1);}
}
if (!hits.length) return src;
const ranges = hits.map(([a, b]) => [map[a], map[b - 1]]).sort((x, y) => x[0] - y[0]);
const merged = [];
for (const r of ranges) {
  const last = merged[merged.length - 1];
  if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
  else merged.push([...r]);
}
let out = '', pos = 0;
for (const [a, b] of merged) { out += src.slice(pos, a) + '****'; pos = b + 1; }
return out + src.slice(pos);
}
function hasUrl(text) { return URL_RE.test(String(text || ''));}
function isReservedId(name) { return RESERVED_ID.some((w) => String(name || '').includes(w));}
module.exports = { mask, hasUrl, isReservedId, WORDS};
