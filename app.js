'use strict';
/*
 * Telsiz – bas-konuş web uygulaması
 *
 * Nasıl çalışır:
 *  - Oda adı + şifreden bir "oda anahtarı" (SHA-256) üretilir. Şifreyi bilmeyen
 *    aynı odayı bulamaz; ses telefonlar arasında doğrudan (WebRTC, şifreli) gider.
 *  - Odadaki ilk kişi "lobi"yi tutar: yeni gelenlere odadakilerin listesini verir.
 *    Lobiyi tutan çıkarsa kalanlardan biri lobiyi devralır.
 *  - Herkes herkese doğrudan bağlıdır. Mikrofon sadece düğmeye basılıyken açıktır.
 */

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);

// Telefonlar farklı ağlardaysa (ör. ikisi de mobil veride) bağlantı için
// STUN/TURN sunucuları kullanılır.
const ICE_SUNUCULARI = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  {
    urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443',
           'turn:openrelay.metered.ca:443?transport=tcp'],
    username: 'openrelayproject', credential: 'openrelayproject',
  },
];

function peerAyarlari() {
  const ayar = { config: { iceServers: ICE_SUNUCULARI }, debug: 0 };
  const sunucu = params.get('sunucu'); // Sadece test için: ?sunucu=localhost:9000
  if (sunucu) {
    const [host, port] = sunucu.split(':');
    Object.assign(ayar, { host, port: Number(port) || 9000, path: '/', secure: false });
    if (params.has('yerel')) ayar.config = { iceServers: [] };
  }
  return ayar;
}

// ------------------------------------------------------------------ Durum
const D = {
  ad: '', odaAdi: '', odaAnahtari: '', benimId: '',
  peer: null,          // Benim bağlantım
  lobiPeer: null,      // Lobiyi ben tutuyorsam
  lobiBag: null,       // Lobiye olan bağlantım
  akis: null,          // Mikrofon
  uyeler: new Map(),   // id -> {id, ad, dc, cagri, ses, bagli, konusuyor}
  konusuyorum: false,
  kapaniyor: true,
  wakeLock: null,
};
window.__telsiz = D; // Hata ayıklama / test için

// ------------------------------------------------------------------ Yardımcılar
async function sha256(metin) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(metin));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function rastgele(n) {
  const a = crypto.getRandomValues(new Uint8Array(n));
  return [...a].map((x) => 'abcdefghijkmnpqrstuvwxyz23456789'[x % 32]).join('');
}
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
const lobiId = () => D.odaAnahtari + '-lobi';

let sesBaglami = null;
function sesBaglaminiAc() {
  try {
    sesBaglami = sesBaglami || new (window.AudioContext || window.webkitAudioContext)();
    if (sesBaglami.state === 'suspended') sesBaglami.resume();
  } catch (_) { /* yoksa bip olmaz */ }
}
function bip(frekans, sure, ses = 0.15) {
  if (!sesBaglami) return;
  const o = sesBaglami.createOscillator(), g = sesBaglami.createGain();
  o.frequency.value = frekans; o.type = 'sine';
  g.gain.setValueAtTime(ses, sesBaglami.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, sesBaglami.currentTime + sure);
  o.connect(g).connect(sesBaglami.destination);
  o.start(); o.stop(sesBaglami.currentTime + sure);
}
function titret(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch (_) {} }

function mikrofon(acik) {
  if (D.akis) D.akis.getAudioTracks().forEach((t) => { t.enabled = acik; });
}

function peerAc(id) {
  return new Promise((coz, reddet) => {
    const p = new Peer(id, peerAyarlari());
    // Not: Bu dinleyiciler sadece açılışa kadar geçerli; sonraki hatalar bağlantıyı kapatmamalı
    const acildi = () => { temizle(); coz(p); };
    const hata = (e) => { temizle(); p.destroy(); reddet(e); };
    const temizle = () => { clearTimeout(zaman); p.off('open', acildi); p.off('error', hata); };
    const zaman = setTimeout(() => hata(new Error('zaman-asimi')), 15000);
    p.on('open', acildi);
    p.on('error', hata);
  });
}

// ------------------------------------------------------------------ Giriş / çıkış
async function baglan(ad, odaAdi, sifre) {
  D.kapaniyor = false;
  D.ad = ad; D.odaAdi = odaAdi;
  D.odaAnahtari = 'tlz' + (await sha256(odaAdi.trim().toLowerCase() + '\u0000' + sifre)).slice(0, 32);
  D.bildirimKanali = 'telsiz-' + (await sha256('bildirim\u0000' + odaAdi.trim().toLowerCase() + '\u0000' + sifre)).slice(0, 24);

  sesBaglaminiAc();
  D.akis = await mikrofonAl();
  mikrofon(false);

  D.benimId = D.odaAnahtari + '-' + rastgele(8);
  D.peer = await peerAc(D.benimId);
  anaPeerOlaylari(D.peer);
  ekranGoster('oda');
  durumYaz('Odaya bağlanılıyor…');
  ekranKilidiniEngelle();
  lobiyeKatil();
  aktifKaydet();
}

function mikrofonAl() {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
  }).then((akis) => { akis.getAudioTracks().forEach(izDinle); return akis; });
}

function izDinle(iz) {
  iz.addEventListener('ended', () => { if (document.visibilityState === 'visible') mikrofonuYenile(); });
}

// iPhone, uygulama alta alınınca / ekran kilitlenince mikrofonu durdurur.
// Geri dönünce mikrofonu yeniden açar ve herkese giden sesi yeni mikrofona bağlarız;
// "Sürekli konuş" açıksa kaldığı yerden devam eder.
let mikrofonYenileniyor = false;
async function mikrofonuYenile() {
  if (D.kapaniyor || mikrofonYenileniyor || !D.akis) return;
  const iz = D.akis.getAudioTracks()[0];
  if (iz && iz.readyState === 'live' && !iz.muted) return;
  mikrofonYenileniyor = true;
  try {
    const yeni = await mikrofonAl();
    if (D.kapaniyor) { yeni.getTracks().forEach((t) => t.stop()); return; }
    const yeniIz = yeni.getAudioTracks()[0];
    yeniIz.enabled = D.konusuyorum;
    for (const u of D.uyeler.values()) {
      const pc = u.cagri && u.cagri.peerConnection;
      if (!pc) continue;
      const gonderici = pc.getSenders().find((s) => (s.track ? s.track.kind === 'audio' : true));
      if (gonderici) await gonderici.replaceTrack(yeniIz).catch(() => {});
    }
    const eski = D.akis;
    D.akis = yeni;
    eski.getTracks().forEach((t) => t.stop());
    if (D.surekli && !D.konusuyorum) pttBas();
  } catch (e) {
    bilgi('Mikrofon yeniden açılamadı. Sürekli konuş düğmesine tekrar dokun.');
  } finally {
    mikrofonYenileniyor = false;
  }
}

// ------------------------------------------------------------------ Kaldığın yerden devam
// Odadayken uygulama kapanırsa (iPhone arka planda kapatabilir), tekrar açınca
// 30 dakika içindeyse odaya ve sürekli konuşmaya kendiliğinden geri dön.
const AKTIF = 'telsizAktif';
const DEVAM_SURESI = 30 * 60 * 1000;
function aktifKaydet() {
  if (D.kapaniyor) return;
  try { localStorage.setItem(AKTIF, JSON.stringify({ zaman: Date.now(), surekli: !!D.surekli })); } catch (_) {}
}
function aktifSil() { try { localStorage.removeItem(AKTIF); } catch (_) {} }

async function kaldiginYerdenDevam() {
  if (!D.kapaniyor) return;
  let aktif, kayit;
  try {
    aktif = JSON.parse(localStorage.getItem(AKTIF) || 'null');
    kayit = JSON.parse(localStorage.getItem('telsiz') || '{}');
  } catch (_) { return; }
  if (!aktif || Date.now() - aktif.zaman > DEVAM_SURESI) return;
  if (!kayit.ad || !kayit.oda || !kayit.sifre) return;
  const linkOda = params.get('oda');
  if (linkOda && linkOda.trim().toLowerCase() !== kayit.oda.trim().toLowerCase()) return;
  if (await girisYap(kayit.ad, kayit.oda, kayit.sifre)) {
    if (aktif.surekli && !D.surekli) surekliDegistir();
    bilgi(aktif.surekli ? 'Odaya geri döndün, sürekli konuşma devam ediyor.' : 'Odaya geri döndün.');
  }
}

function ayril() {
  D.kapaniyor = true;
  D.surekli = false;
  if (D.konusuyorum) pttBirak(true);
  for (const id of [...D.uyeler.keys()]) uyeSil(id);
  try { D.lobiBag && D.lobiBag.close(); } catch (_) {}
  try { D.lobiPeer && D.lobiPeer.destroy(); } catch (_) {}
  try { D.peer && D.peer.destroy(); } catch (_) {}
  if (D.akis) D.akis.getTracks().forEach((t) => t.stop());
  Object.assign(D, { peer: null, lobiPeer: null, lobiBag: null, lobiKayitli: null, akis: null });
  try { D.wakeLock && D.wakeLock.release(); } catch (_) {}
  ekranGoster('giris');
}

function anaPeerOlaylari(p) {
  p.on('connection', (dc) => {
    const u = D.uyeler.get(dc.peer) || uyeOlustur(dc.peer, dc.metadata && dc.metadata.ad);
    veriKanaliKur(u, dc);
  });
  p.on('call', (cagri) => {
    const u = D.uyeler.get(cagri.peer) || uyeOlustur(cagri.peer, cagri.metadata && cagri.metadata.ad);
    cagri.answer(D.akis);
    cagriKur(u, cagri);
  });
  p.on('disconnected', () => {
    if (D.kapaniyor) return;
    durumYaz('Sunucu bağlantısı koptu, yeniden bağlanılıyor…');
    setTimeout(() => { if (!D.kapaniyor && p.disconnected && !p.destroyed) p.reconnect(); }, 1500);
  });
  p.on('open', () => durumGuncelle());
  p.on('error', (e) => {
    if (e.type === 'peer-unavailable') return; // Çıkmış biri; önemli değil
    console.warn('Peer hatası:', e.type, e);
    if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error') {
      durumYaz('İnternet bağlantısı sorunlu…');
    }
  });
}

// ------------------------------------------------------------------ Lobi
async function lobiyeKatil() {
  if (D.katiliyor) return;
  D.katiliyor = true;
  try {
    while (!D.kapaniyor && !D.lobiBag) {
      // Önce lobiyi kurmayı dene: lobi zaten varsa sunucu hemen "dolu" der, o zaman ona bağlan.
      if (!D.lobiPeer || D.lobiPeer.destroyed) await lobiKur();
      if (D.kapaniyor) return;
      if (await lobiyeBaglan()) return;
      await bekle(400 + Math.random() * 1200);
    }
  } finally { D.katiliyor = false; }
}

function lobiyeBaglan() {
  return new Promise((coz) => {
    if (!D.peer || D.peer.destroyed) return coz(false);
    const hedef = lobiId();
    const dc = D.peer.connect(hedef, { reliable: true, metadata: { ad: D.ad } });
    let bitti = false;
    const sonuc = (ok) => {
      if (bitti) return; bitti = true;
      clearTimeout(zaman); D.peer && D.peer.off('error', hataDinle);
      if (!ok) { try { dc.close(); } catch (_) {} }
      coz(ok);
    };
    const hataDinle = (e) => {
      if (e.type === 'peer-unavailable' && String(e.message).includes(hedef)) sonuc(false);
    };
    const zaman = setTimeout(() => sonuc(false), 8000);
    D.peer.on('error', hataDinle);

    dc.on('open', () => { D.lobiBag = dc; D.lobiSon = Date.now(); sonuc(true); durumGuncelle(); });
    dc.on('data', (veri) => {
      D.lobiSon = Date.now();
      if (veri && veri.tip === 'liste') veri.uyeler.forEach((m) => uyeyeBaglan(m.id, m.ad));
    });
    dc.on('close', () => lobiKayboldu(dc));
    dc.on('error', () => sonuc(false));
  });
}

function lobiKayboldu(dc) {
  if (D.lobiBag !== dc) return;
  D.lobiBag = null;
  try { dc.close(); } catch (_) {}
  durumGuncelle();
  if (!D.kapaniyor) setTimeout(lobiyeKatil, Math.random() * 1500); // Lobiyi devral / yeniden bağlan
}

async function lobiKur() {
  let p;
  try { p = await peerAc(lobiId()); } catch (e) { return false; } // Başkası lobiyi tutuyor
  if (D.kapaniyor) { p.destroy(); return false; }
  D.lobiPeer = p;
  const kayitli = new Map(); // id -> {ad, dc, son}
  D.lobiKayitli = kayitli;
  p.on('connection', (dc) => {
    dc.on('open', () => {
      const liste = [...kayitli].map(([id, k]) => ({ id, ad: k.ad }));
      dc.send({ tip: 'liste', uyeler: liste });
      kayitli.set(dc.peer, { ad: (dc.metadata && dc.metadata.ad) || '?', dc, son: Date.now() });
    });
    dc.on('data', (v) => {
      const k = kayitli.get(dc.peer);
      if (k && k.dc === dc) k.son = Date.now();
      if (v && v.tip === 'ping') { try { dc.send({ tip: 'pong' }); } catch (_) {} }
    });
    dc.on('close', () => { if (kayitli.get(dc.peer)?.dc === dc) kayitli.delete(dc.peer); });
  });
  p.on('disconnected', () => {
    if (!D.kapaniyor && !p.destroyed) setTimeout(() => !p.destroyed && p.reconnect(), 1500);
  });
  p.on('error', (e) => console.warn('Lobi hatası:', e.type));
  return true;
}

// ------------------------------------------------------------------ Üyeler
function uyeOlustur(id, ad) {
  const u = { id, ad: ad || 'Biri', dc: null, cagri: null, ses: null, bagli: false, konusuyor: false, son: Date.now() };
  D.uyeler.set(id, u);
  ciz();
  return u;
}

function uyeyeBaglan(id, ad) {
  if (!id || id === D.benimId || D.uyeler.has(id) || !id.startsWith(D.odaAnahtari)) return;
  const u = uyeOlustur(id, ad);
  veriKanaliKur(u, D.peer.connect(id, { reliable: true, metadata: { ad: D.ad } }));
  cagriKur(u, D.peer.call(id, D.akis, { metadata: { ad: D.ad } }));
}

function veriKanaliKur(u, dc) {
  if (u.dc && u.dc !== dc) { try { u.dc.close(); } catch (_) {} }
  u.dc = dc;
  const acildi = () => {
    u.bagli = true;
    u.son = Date.now();
    dc.send({ tip: 'merhaba', ad: D.ad, konusuyor: D.konusuyorum });
    ciz();
  };
  if (dc.open) acildi(); else dc.on('open', acildi);
  dc.on('data', (v) => { if (u.dc === dc) u.son = Date.now(); veriGeldi(u, v); });
  dc.on('close', () => { if (u.dc === dc) uyeSil(u.id); });
  dc.on('error', () => {});
}

function cagriKur(u, cagri) {
  if (u.cagri && u.cagri !== cagri) { try { u.cagri.close(); } catch (_) {} }
  u.cagri = cagri;
  cagri.on('stream', (akis) => sesCal(u, akis));
  cagri.on('error', () => {});
}

function sesCal(u, akis) {
  if (!u.ses) {
    u.ses = document.createElement('audio');
    u.ses.autoplay = true;
    u.ses.setAttribute('playsinline', '');
    document.body.appendChild(u.ses);
  }
  if (u.ses.srcObject !== akis) u.ses.srcObject = akis;
  const oynat = u.ses.play();
  if (oynat) oynat.catch(() => $('#sesAc').classList.remove('gizli'));
}

function uyeSil(id) {
  const u = D.uyeler.get(id);
  if (!u) return;
  D.uyeler.delete(id);
  try { u.dc && u.dc.close(); } catch (_) {}
  try { u.cagri && u.cagri.close(); } catch (_) {}
  if (u.ses) { u.ses.srcObject = null; u.ses.remove(); }
  ciz();
}

function veriGeldi(u, v) {
  if (!v || typeof v !== 'object') return;
  if (v.tip === 'merhaba') {
    u.ad = String(v.ad || u.ad).slice(0, 20);
    u.konusuyor = !!v.konusuyor;
  } else if (v.tip === 'konus') {
    const once = u.konusuyor;
    u.konusuyor = !!v.aktif;
    if (!once && u.konusuyor) { bip(1200, 0.06, 0.08); titret(40); }
    if (once && !u.konusuyor) bip(600, 0.12, 0.08); // "tamam" bipi
  }
  ciz();
}

// ------------------------------------------------------------------ Kalp atışı
// Her 2 sn'de bir herkese "buradayım" de. 8 sn ses çıkarmayanı düşür.
const ZAMAN_ASIMI = 8000;
setInterval(() => {
  if (D.kapaniyor) return;
  aktifKaydet();
  const simdi = Date.now();
  herkeseGonder({ tip: 'ping' });
  for (const u of [...D.uyeler.values()]) {
    if (simdi - u.son > (u.bagli ? ZAMAN_ASIMI : 20000)) uyeSil(u.id);
  }
  if (D.lobiBag) {
    try { D.lobiBag.send({ tip: 'ping' }); } catch (_) {}
    if (simdi - D.lobiSon > ZAMAN_ASIMI) lobiKayboldu(D.lobiBag);
  }
  if (D.lobiKayitli) {
    for (const [id, k] of [...D.lobiKayitli]) {
      if (simdi - k.son > ZAMAN_ASIMI) { D.lobiKayitli.delete(id); try { k.dc.close(); } catch (_) {} }
    }
  }
}, 2000);

function herkeseGonder(veri) {
  for (const u of D.uyeler.values()) {
    if (u.dc && u.dc.open) { try { u.dc.send(veri); } catch (_) {} }
  }
}

// ------------------------------------------------------------------ Bildirimler
// Uygulamayı açık olmayan arkadaşlara bildirim, ücretsiz ntfy servisi üzerinden gider.
// Arkadaşlar App Store'dan "ntfy" uygulamasını kurup odanın gizli kanalına abone olur.
// Kanal adı oda adı + şifreden üretilir; şifreyi bilmeyen kanalı bulamaz.
const BILDIRIM_SUNUCUSU = 'https://ntfy.sh';
const KONUSMA_BILDIRIM_ARASI = 2 * 60 * 1000; // Aynı kişi en fazla 2 dakikada bir "konuşuyor" bildirimi yollar
const CAGRI_ARASI = 15 * 1000;
let sonKonusmaBildirimi = 0, sonCagri = 0;

function odaLinki() {
  return location.origin + location.pathname + '?oda=' + encodeURIComponent(D.odaAdi);
}

function bildirimGonder(baslik, mesaj, oncelik) {
  if (!D.bildirimKanali) return Promise.resolve(false);
  // Gövde düz metin olarak gönderilir (ek CORS isteği gerekmez); ntfy kök adresine gelen JSON'u tanır.
  return fetch(BILDIRIM_SUNUCUSU + '/', {
    method: 'POST',
    body: JSON.stringify({
      topic: D.bildirimKanali, title: baslik, message: mesaj,
      tags: ['studio_microphone'], priority: oncelik || 4, click: odaLinki(),
    }),
  }).then((y) => y.ok).catch(() => false);
}

function konusmaBildirimi() {
  const simdi = Date.now();
  if (simdi - sonKonusmaBildirimi < KONUSMA_BILDIRIM_ARASI) return;
  sonKonusmaBildirimi = simdi;
  bildirimGonder('📻 ' + D.odaAdi, D.ad + ' telsizde konuşuyor. Dinlemek için dokun.', 4);
}

async function herkesiCagir() {
  const simdi = Date.now();
  if (simdi - sonCagri < CAGRI_ARASI) { bilgi('Biraz bekle, az önce çağrı gönderdin.'); return; }
  sonCagri = simdi;
  const ok = await bildirimGonder('📣 Telsiz çağrısı', D.ad + ' seni "' + D.odaAdi + '" odasına çağırıyor!', 5);
  bilgi(ok ? 'Çağrı gönderildi.' : 'Çağrı gönderilemedi. İnternet bağlantını kontrol et.');
}

let bilgiZaman = null;
function bilgi(metin) {
  const b = $('#bilgi');
  b.textContent = metin; b.classList.remove('gizli');
  clearTimeout(bilgiZaman); bilgiZaman = setTimeout(() => b.classList.add('gizli'), 3000);
}

// ------------------------------------------------------------------ Bas-konuş
// Aynı anda birden fazla kişi konuşabilir: herkesin sesi ayrı ayrı çalınır ve karışır.
function konusanlar() {
  return [...D.uyeler.values()].filter((u) => u.konusuyor);
}

function pttBas() {
  if (D.konusuyorum || !D.akis) return;
  sesBaglaminiAc();
  D.konusuyorum = true;
  mikrofon(true);
  herkeseGonder({ tip: 'konus', aktif: true });
  titret(30);
  konusmaBildirimi();
  ciz();
}

// zorla=true değilse, "Sürekli konuş" açıkken bas-konuş düğmesini bırakmak mikrofonu kapatmaz
function pttBirak(zorla) {
  if (!D.konusuyorum) return;
  if (D.surekli && zorla !== true) return;
  D.konusuyorum = false;
  // Son hecenin kesilmemesi için mikrofonu biraz sonra kapat
  setTimeout(() => { if (!D.konusuyorum) mikrofon(false); }, 250);
  herkeseGonder({ tip: 'konus', aktif: false });
  ciz();
}

// "Sürekli konuş": bir dokunuşla mikrofon açık kalır, tekrar dokununca kapanır
function surekliDegistir() {
  if (!D.akis) return;
  if (D.surekli) {
    D.surekli = false;
    pttBirak(true);
  } else {
    D.surekli = true;
    if (!D.konusuyorum) pttBas();
  }
  aktifKaydet();
  ciz();
}

function pttKur() {
  const btn = $('#ptt');
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { btn.setPointerCapture(e.pointerId); } catch (_) {}
    pttBas();
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ad) => btn.addEventListener(ad, () => pttBirak()));
  $('#surekliBtn').addEventListener('click', surekliDegistir);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  // Bilgisayarda boşluk tuşu ile de çalışsın
  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !e.repeat && !$('#oda').classList.contains('gizli')) { e.preventDefault(); pttBas(); }
  });
  document.addEventListener('keyup', (e) => { if (e.code === 'Space') pttBirak(); });
  window.addEventListener('blur', () => pttBirak());
}

// ------------------------------------------------------------------ Ekran
function ekranGoster(ad) {
  $('#giris').classList.toggle('gizli', ad !== 'giris');
  $('#oda').classList.toggle('gizli', ad !== 'oda');
  $('#sesAc').classList.add('gizli');
  if (ad === 'oda') { $('#odaBaslik').textContent = '📻 ' + D.odaAdi; ciz(); }
}

let ozelDurum = '';
function durumYaz(metin) { ozelDurum = metin; durumGuncelle(true); }
function durumGuncelle(ozel) {
  if (!ozel) ozelDurum = '';
  const n = [...D.uyeler.values()].filter((u) => u.bagli).length;
  $('#baglantiDurum').textContent = ozelDurum ||
    (D.lobiBag ? (n ? `Bağlı · ${n + 1} kişi` : 'Bağlı · Odada senden başka kimse yok') : 'Odaya bağlanılıyor…');
}

function ciz() {
  durumGuncelle(!!ozelDurum && !D.lobiBag);
  const liste = $('#uyeler');
  liste.textContent = '';
  const ekle = (ad, bagli, konusuyor, etiket) => {
    const li = document.createElement('li');
    if (konusuyor) li.className = 'konusuyor';
    const n = document.createElement('span'); n.className = 'nokta' + (bagli ? ' bagli' : '');
    const a = document.createElement('span'); a.textContent = ad;
    const e = document.createElement('span'); e.className = 'etiket'; e.textContent = etiket;
    li.append(n, a, e); liste.appendChild(li);
  };
  ekle(D.ad + ' (sen)', true, D.konusuyorum, D.konusuyorum ? 'konuşuyor' : '');
  const uyeler = [...D.uyeler.values()].sort((a, b) => a.ad.localeCompare(b.ad, 'tr'));
  for (const u of uyeler) ekle(u.ad, u.bagli, u.konusuyor, u.konusuyor ? 'konuşuyor' : (u.bagli ? '' : 'bağlanıyor…'));
  $('#kisiSayisi').textContent = `Odadakiler (${uyeler.filter((u) => u.bagli).length + 1})`;

  const kanal = $('#kanal'), btn = $('#ptt');
  const digerleri = konusanlar().map((u) => u.ad);
  kanal.className = ''; btn.className = '';
  const sb = $('#surekliBtn');
  sb.classList.toggle('acik', !!D.surekli);
  sb.textContent = D.surekli ? '⏹  Sürekli konuşmayı kapat' : '🎙️  Sürekli konuş';
  $('#surekliNot').classList.toggle('gizli', !D.surekli);
  if (D.surekli) {
    kanal.textContent = digerleri.length ? '🎙️ Mikrofonun açık · ' + digerleri.join(', ') + ' de konuşuyor' : '🎙️ Mikrofonun sürekli açık';
    kanal.className = 'ben'; btn.className = 'basili';
    btn.innerHTML = 'MİKROFON<br>AÇIK<small>sürekli konuşuyorsun</small>';
  } else if (D.konusuyorum) {
    kanal.textContent = digerleri.length ? '🎙️ Sen ve ' + digerleri.join(', ') + ' konuşuyor' : '🎙️ Sen konuşuyorsun';
    kanal.className = 'ben'; btn.className = 'basili';
    btn.innerHTML = 'KONUŞ<br>…<small>bırakınca biter</small>';
  } else if (digerleri.length) {
    kanal.textContent = '🔊 ' + digerleri.join(', ') + ' konuşuyor'; kanal.className = 'dolu';
    btn.innerHTML = 'BAS<br>KONUŞ<small>sen de katılabilirsin</small>';
  } else {
    kanal.textContent = 'Kanal boş';
    btn.innerHTML = 'BAS<br>KONUŞ<small>basılı tut</small>';
  }
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function ekranKilidiniEngelle() {
  try { if ('wakeLock' in navigator) D.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { aktifKaydet(); return; }
  if (D.kapaniyor) { kaldiginYerdenDevam(); return; }
  setTimeout(mikrofonuYenile, 600);
  ekranKilidiniEngelle();
  sesBaglaminiAc();
  for (const u of D.uyeler.values()) if (u.ses) u.ses.play().catch(() => {});
  if (D.peer && D.peer.disconnected && !D.peer.destroyed) D.peer.reconnect();
  if (D.lobiBag && Date.now() - D.lobiSon > ZAMAN_ASIMI) lobiKayboldu(D.lobiBag);
});
window.addEventListener('pagehide', () => { if (!D.kapaniyor) { aktifKaydet(); ayril(); } });
window.addEventListener('pageshow', (e) => { if (e.persisted) kaldiginYerdenDevam(); });

// ------------------------------------------------------------------ Başlangıç
let girisSuruyor = false;
async function girisYap(ad, oda, sifre) {
  if (girisSuruyor) return false;
  girisSuruyor = true;
  $('#girisHata').textContent = '';
  $('#baglanBtn').disabled = true; $('#baglanBtn').textContent = 'Bağlanıyor…';
  try {
    localStorage.setItem('telsiz', JSON.stringify({ ad, oda, sifre }));
    await baglan(ad, oda, sifre);
    return true;
  } catch (err) {
    console.error(err);
    ayril();
    $('#girisHata').textContent =
      err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
        ? 'Mikrofon izni verilmedi. Ayarlar → Safari → Mikrofon\'dan izin ver.'
        : 'Bağlanılamadı. İnternet bağlantını kontrol edip tekrar dene.';
    return false;
  } finally {
    girisSuruyor = false;
    $('#baglanBtn').disabled = false; $('#baglanBtn').textContent = 'Bağlan';
  }
}

function basla() {
  const kayit = JSON.parse(localStorage.getItem('telsiz') || '{}');
  $('#ad').value = kayit.ad || '';
  $('#odaAdi').value = params.get('oda') || kayit.oda || '';
  if (!params.get('oda') && kayit.sifre) $('#sifre').value = kayit.sifre;

  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
              (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const kurulu = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (ios && !kurulu) $('#kurIpucu').classList.remove('gizli');

  $('#girisForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const ad = $('#ad').value.trim(), oda = $('#odaAdi').value.trim(), sifre = $('#sifre').value;
    if (ad && oda && sifre) girisYap(ad, oda, sifre);
  });

  $('#ayrilBtn').addEventListener('click', () => { aktifSil(); ayril(); if (guncellemeHazir) location.reload(); });
  $('#sesAc').addEventListener('click', () => {
    sesBaglaminiAc();
    for (const u of D.uyeler.values()) if (u.ses) u.ses.play().catch(() => {});
    $('#sesAc').classList.add('gizli');
  });
  $('#cagirBtn').addEventListener('click', herkesiCagir);
  $('#bildirimBtn').addEventListener('click', () => {
    $('#kanalAdi').textContent = D.bildirimKanali;
    $('#bildirimPencere').classList.remove('gizli');
  });
  $('#pencereKapat').addEventListener('click', () => $('#bildirimPencere').classList.add('gizli'));
  $('#kanalKopyala').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(D.bildirimKanali); bilgi('Kanal adı kopyalandı.'); }
    catch (_) { bilgi('Kopyalanamadı; kanal adını elle yaz.'); }
  });
  $('#davetBtn').addEventListener('click', async () => {
    const url = odaLinki();
    const metin = `Telsiz odama katıl! Oda: ${D.odaAdi} (şifreyi ayrıca söyleyeceğim)`;
    try {
      if (navigator.share) await navigator.share({ title: 'Telsiz', text: metin, url });
      else { await navigator.clipboard.writeText(metin + '\n' + url); alert('Davet linki kopyalandı.'); }
    } catch (_) {}
  });
  pttKur();
  kaldiginYerdenDevam();

  otomatikGuncelleme();
}
// ------------------------------------------------------------------ Otomatik güncelleme
// Ana ekrana eklenmiş uygulama her açılışta ve 5 dakikada bir yeni sürüm var mı diye bakar.
// Yeni sürüm gelince: giriş ekranındaysan hemen yenilenir; odadaysan seni kesmemek için
// "Çık"a basınca yenilenir.
let guncellemeHazir = false;
function otomatikGuncelleme() {
  if (!('serviceWorker' in navigator)) return;
  const ilkKurulum = !navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((kayit) => {
    const kontrolEt = () => kayit.update().catch(() => {});
    setInterval(kontrolEt, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') kontrolEt(); });
    window.addEventListener('online', kontrolEt);
  }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (ilkKurulum || guncellemeHazir) return; // İlk kurulumda yenilemeye gerek yok
    guncellemeHazir = true;
    if (D.kapaniyor) location.reload();
    else bilgi('Yeni sürüm indi. Odadan çıkınca yüklenecek.');
  });
}

basla();
