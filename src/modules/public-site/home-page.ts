/** The public home page, from the client's design. The marks in double braces are filled in once, below. */
import type { Request, Response } from "express";
import { APP_STORE_URL, PLAY_STORE_URL } from "../public-stores/app-links";
import { publicOrigin, scriptJson } from "../public-stores/public-seo";
import { siteFile } from "./site-files";

const PICTURES = ["egusi_raw", "egusi_cooked", "rice_raw", "rice_cooked", "plantain_raw", "plantain_cooked"];
const TITLE = "Eki | Sell foodstuffs and home cooking from one store";
const DESCRIPTION = "Eki gives your food business one store for foodstuffs and home cooking. One link to share, one place to take orders and get paid. Download it on iPhone and Android.";
let ready: string | undefined;

/** What link previews and search engines read. */
function headTags(): string {
  const url = `${publicOrigin()}/`;
  const image = `${publicOrigin()}${siteFile("share.jpg")}`;
  const data = [
    { "@context": "https://schema.org", "@type": "Organization", name: "Eki", url, logo: `${publicOrigin()}${siteFile("icon-180.png")}`, sameAs: ["https://www.instagram.com/joineki"] },
    { "@context": "https://schema.org", "@type": "MobileApplication", name: "Eki", operatingSystem: "iOS, Android", applicationCategory: "BusinessApplication", installUrl: [APP_STORE_URL, PLAY_STORE_URL], offers: { "@type": "Offer", price: 0, priceCurrency: "GBP" } },
  ];
  return `<link rel="canonical" href="${url}">
<meta property="og:site_name" content="Eki"><meta property="og:type" content="website"><meta property="og:title" content="${TITLE}"><meta property="og:description" content="${DESCRIPTION}"><meta property="og:url" content="${url}">
<meta property="og:image" content="${image}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Sell the egusi. Sell the soup. A bowl that is half raw egusi seeds and half egusi soup.">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">${scriptJson(data)}</script>`;
}

export function renderHomePage(): string {
  ready ??= PAGE
    .replace("{{HEAD}}", () => headTags())
    .replace("{{PICTURES}}", () => JSON.stringify(Object.fromEntries(PICTURES.map((name) => [name, siteFile(`${name}.webp`)]))))
    .replace(/\{\{([\w.-]+)\}\}/g, (_mark, name: string) => siteFile(name));
  return ready;
}

export function getPublicHomePage(_request: Request, response: Response): void {
  response.setHeader("Cache-Control", "public, max-age=300, s-maxage=900");
  response.status(200).type("html").send(renderHomePage());
}

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Eki | Sell foodstuffs and home cooking from one store</title>
<meta name="description" content="Eki gives your food business one store for foodstuffs and home cooking. One link to share, one place to take orders and get paid. Download it on iPhone and Android.">
<meta name="apple-itunes-app" content="app-id=6776307497"><meta name="theme-color" content="#14523A"><link rel="icon" href="{{icon-180.png}}"><link rel="apple-touch-icon" href="{{icon-180.png}}"><link rel="preload" as="font" type="font/woff2" crossorigin href="{{inter.woff2}}">
{{HEAD}}
<style>
@font-face{font-family:Inter;src:url({{inter.woff2}}) format('woff2');font-weight:100 900;font-display:swap}
:root{color-scheme:light;--deep:#14523A;--green:#1B6B4A;--leaf:#CCE5D9;--mist:#E8F5EE;--oil:#C93F14;--yellow:#F7C52B;--ink:#101010;--mute:#565c66;--line:#E5E7EA}
*{box-sizing:border-box;min-width:0}html{scroll-padding-top:76px;scroll-behavior:smooth}
body{margin:0;background:#fff;color:var(--ink);font:17px/1.55 Inter,system-ui,sans-serif;overflow-x:clip}
h1,h2,h3,p,ul,ol,dl,dd,figure{margin:0;padding:0}ul,ol{list-style:none}img{display:block;max-width:100%}a{color:inherit}
h2{font-size:clamp(34px,5.2vw,64px);line-height:1.02;letter-spacing:-.035em;font-weight:800;text-wrap:balance}
h3{font-size:21px;line-height:1.2;letter-spacing:-.015em;font-weight:700}
.w{width:min(1240px,100% - 40px);margin-inline:auto}.band{padding-block:clamp(72px,9vw,136px)}
.lead{font-size:clamp(18px,1.7vw,21px);line-height:1.5;max-width:36em;text-wrap:pretty}
.stores{display:flex;flex-wrap:wrap;gap:12px}
.btn{display:inline-flex;flex-direction:column;justify-content:center;min-height:60px;padding:8px 30px;border-radius:50px;background:var(--ink);color:#fff;text-decoration:none;font-size:19px;font-weight:700;line-height:1.15;letter-spacing:-.01em}
.btn small{font-size:13px;font-weight:500;letter-spacing:0;opacity:.85}.btn:hover{background:var(--green)}
.on .btn{background:#fff;color:var(--ink)}.on .btn:hover{background:var(--yellow)}
:focus-visible{outline:3px solid var(--yellow);outline-offset:3px;box-shadow:0 0 0 3px var(--ink)}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head><body>

<style>
.nav{position:sticky;top:0;z-index:20;background:#fff}
.nav .w{display:flex;align-items:center;gap:28px;height:64px}
.logo{display:inline-block;margin-right:auto}.logo img{width:62px;height:auto}footer .logo img{width:78px}
.nav nav{display:flex;gap:26px}.nav nav a{text-decoration:none;font-size:15px;font-weight:550;padding:12px 0}.nav nav a:hover{text-decoration:underline;text-underline-offset:5px}
.get{background:var(--green);color:#fff;text-decoration:none;font-weight:650;font-size:15px;padding:0 22px;border-radius:50px;height:44px;display:flex;align-items:center;white-space:nowrap}.get:hover{background:var(--deep)}
@media(max-width:860px){.nav nav{display:none}}
</style>
<header class="nav"><div class="w"><a class="logo" href="#top" aria-label="Eki, back to top"><img src="{{logo-green.webp}}" alt="Eki" width="156" height="92"></a>
<nav aria-label="Main"><a href="#foodstuffs">Foodstuffs</a><a href="#homecook">Home Cook</a><a href="#grow">Grow</a><a href="#buyers">For buyers</a></nav>
<a class="get" href="#get" data-store>Get the app</a></div></header>

<main id="top">
<style>
.hero{--p:.5;--b:min(600px,64cqw,62vh);container-type:inline-size;color:#fff;position:relative;background:linear-gradient(90deg,var(--deep) calc(var(--p)*100%),var(--oil) calc(var(--p)*100%));overflow:hidden}
.stage{--b:min(620px,46cqw,60vh);position:relative;display:grid;grid-template-columns:1fr var(--b) 1fr;align-items:center;gap:clamp(12px,2.4cqw,40px);padding:22px clamp(20px,4cqw,64px) 16px}
.hero h1{display:contents;font-size:clamp(40px,6.6cqw,112px);line-height:.92;letter-spacing:-.05em;font-weight:850}
.hero h1 span{position:relative;z-index:2;pointer-events:none}.hero h1 .l{grid-column:1;text-align:right}.hero h1 .r{grid-column:3}
.hero h1 i{font-style:normal;display:block}
.bowl{grid-column:2;grid-row:1;position:relative;width:var(--b);aspect-ratio:1}
.bowl img{position:absolute;inset:0;width:100%;height:100%}
.bowl .ck{clip-path:inset(-10% -10% -10% calc((var(--p) - .5)*100cqw + var(--b)/2))}
.seam{position:absolute;top:0;bottom:-90px;left:calc(var(--p)*100%);width:2px;margin-left:-1px;background:#fff;pointer-events:none;z-index:1}
.knob{position:absolute;left:50%;top:calc(100% - 106px - var(--b)/2);width:58px;height:58px;margin:-29px;border-radius:50%;background:#fff;box-shadow:0 6px 20px rgba(0,0,0,.35);display:grid;place-items:center}
#seam{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:ew-resize;touch-action:pan-y;z-index:3}
#seam:focus-visible~.seam .knob{outline:4px solid var(--yellow);outline-offset:3px}
.dish{position:relative;z-index:4;display:flex;justify-content:center;gap:8px;padding:4px 20px 26px;border:0;margin:0}
.dish button{font:600 15px Inter,sans-serif;color:#fff;background:rgba(0,0,0,.26);border:0;border-radius:50px;height:44px;padding:0 20px;cursor:pointer}.dish button[aria-pressed=true]{background:#fff;color:var(--ink)}
.pitch{display:grid;grid-template-columns:1.25fr 1fr;gap:24px 60px;align-items:center;padding-block:clamp(28px,3.4vw,48px)}
.pitch p{font-size:clamp(19px,2vw,25px);line-height:1.4;letter-spacing:-.012em;text-wrap:pretty}.pitch .stores{justify-content:flex-end}.pitch div>small{display:block;font-size:15px;color:var(--mute);margin-top:12px;text-align:right}
@container(max-width:820px){.stage{--b:min(520px,80cqw,50vh);grid-template-columns:1fr 1fr;gap:16px 24px;padding:26px 20px 14px}.hero h1{font-size:clamp(38px,11.4cqw,84px)}.hero h1 .l{text-align:left}.hero h1 .r{grid-column:2}.bowl{grid-column:1/3;grid-row:2;justify-self:center}}
@media(max-width:820px){.pitch{grid-template-columns:1fr;padding-top:22px}.pitch>div{order:-1}.pitch .stores{justify-content:flex-start}.pitch div>small{text-align:left}.btn{flex:1 1 150px;padding-inline:22px}.btn small{white-space:nowrap}.foot a:not(.btn){flex:none}}
</style>
<section class="hero" id="hero">
 <div class="stage">
  <h1><span class="l">Sell the <i id="rw">egusi.</i></span> <span class="r">Sell the <i id="cw">soup.</i></span></h1>
  <div class="bowl"><img id="ri" src="{{egusi_raw.webp}}" alt="Enamel bowl of raw egusi seeds" width="1100" height="1100"><img id="ci" class="ck" src="{{egusi_cooked.webp}}" alt="The same bowl filled with cooked egusi soup" width="1100" height="1100"></div>
  <input id="seam" type="range" min="4" max="96" value="50" aria-label="Slide between the foodstuff and the cooked dish">
  <div class="seam"><div class="knob"><svg width="28" height="20" viewBox="0 0 28 20" fill="none" stroke="#101010" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3 2 10l6 7M20 3l6 7-6 7"/></svg></div></div>
 </div>
 <div class="dish" role="group" aria-label="Choose a food"><button type="button" aria-pressed="true" data-d="egusi">Egusi</button><button type="button" aria-pressed="false" data-d="rice">Rice</button><button type="button" aria-pressed="false" data-d="plantain">Plantain</button></div>
</section>
<section class="w pitch"><p>Eki gives your food business one store for foodstuffs and home cooking. Share one link. Take every order. Get paid in one place.</p>
<div><div class="stores"><a class="btn" href="https://apps.apple.com/app/id6776307497"><small>Download on the</small>App Store</a><a class="btn" href="https://play.google.com/store/apps/details?id=com.ekiapp.mobile"><small>Get it on</small>Google Play</a></div><small>Free to download on iPhone and Android.</small></div></section>

<style>
.dm{background:var(--mist)}.dm .w{display:grid;grid-template-columns:1fr 1fr;gap:48px clamp(40px,7vw,110px);align-items:center}
.dm .lead{margin-top:24px}.dm .lead+.lead{margin-top:14px}
.chat{display:grid;gap:10px;justify-items:start}.chat li{background:#fff;border-radius:22px 22px 22px 6px;padding:13px 20px;font-size:clamp(17px,1.7vw,21px);max-width:88%}.chat li:nth-child(3n+2){margin-left:9%}.chat li:nth-child(3n){margin-left:4%}
.chat .me{overflow-wrap:anywhere;justify-self:end;margin:14px 0 0!important;background:var(--green);color:#fff;border-radius:22px 22px 6px 22px;font-weight:600}
@media(max-width:820px){.dm .w{grid-template-columns:1fr}}
</style>
<section class="dm band"><div class="w"><div><h2>Your food sells. Your DMs lose the orders.</h2><p class="lead">You answer the same questions all day, chase screenshots of transfers and write orders on the back of an envelope. Some buyers give up before you reply.</p><p class="lead">Keep your WhatsApp and Instagram. Just send your Eki link, and let your store take the order.</p></div>
<ul class="chat" aria-label="Example messages from buyers"><li>How much is the ground egusi?</li><li>Are you cooking this Saturday?</li><li>I’ve sent it. Did you see my transfer?</li><li>Do you deliver to my side?</li><li>Hello??</li><li class="me">It’s all here: culinarytales.app/store/mamat</li></ul></div></section>

<style>
.meet .w{display:grid;grid-template-columns:1fr auto;gap:56px clamp(30px,5vw,80px);align-items:center}.meet .lead{margin:24px 0 34px}
.meet dl{display:grid;gap:22px}.meet dt{font-weight:700;font-size:20px;letter-spacing:-.01em}.meet dd{color:var(--mute);max-width:32em}
.pair{display:flex;gap:22px}.pair .ph:last-child{margin-top:64px}
.ph{flex:none;width:286px;height:600px;border-radius:44px;background:#0c0c0c;padding:9px;font-size:13px;line-height:1.4;color:var(--ink);box-shadow:0 30px 60px -20px rgba(10,40,28,.45)}
.sc{height:100%;border-radius:36px;background:#fff;overflow:hidden;display:flex;flex-direction:column;padding:14px 15px 0;text-align:left}
.st{display:flex;justify-content:space-between;font-weight:650;padding:0 8px 10px}.st i{width:22px;height:11px;border-radius:3px;border:1.5px solid currentColor;background:linear-gradient(90deg,currentColor 70%,transparent 0);align-self:center}
.sc b{font-weight:650}.t{font-size:19px;font-weight:750;letter-spacing:-.02em;line-height:1.2;margin:4px 0 6px}.g{color:#5f6672}
.pic{height:128px;border-radius:16px;background-size:250%;background-position:50% 50%;margin-bottom:10px;flex:none}
.tab{display:flex;gap:6px;margin:10px 0}.tab button,.tab span{font:600 12.5px Inter,sans-serif;border:1px solid var(--line);background:#fff;color:var(--ink);border-radius:50px;padding:0 11px;height:36px;display:flex;align-items:center;white-space:nowrap}.tab button{cursor:pointer}.tab [aria-pressed=true],.tab .y{background:var(--mist);border-color:var(--green);color:var(--deep)}
.row{display:flex;align-items:center;gap:10px;border:1px solid var(--line);border-radius:14px;padding:9px 11px;margin-bottom:7px}.row>div{flex:1}.row .g{display:block;font-size:13px}.row img{width:38px;height:38px}
.go{margin-top:auto;background:var(--green);color:#fff;border-radius:50px;text-align:center;font-weight:650;font-size:14px;padding:12px;margin-bottom:18px;flex:none}
.tick{display:flex;align-items:center;gap:9px;padding:7px 0}.tick::before{content:"";width:17px;height:17px;border-radius:50%;background:var(--green);flex:none}.tick.no::before{background:#fff;box-shadow:inset 0 0 0 1.5px #b9bec6}.tick span{margin-left:auto;color:#5f6672}
.note{background:var(--mist);color:var(--deep);border-radius:12px;padding:9px 12px;margin:6px 0 8px}
@media(max-width:1120px){.meet .w{grid-template-columns:1fr}}
@media(max-width:680px){.pair{overflow-x:auto;scroll-snap-type:x mandatory;margin-inline:-20px;padding:0 20px 50px;gap:16px}.pair .ph{scroll-snap-align:center}.pair .ph:last-child{margin-top:0}}
</style>
<section class="meet band"><div class="w"><div><h2>One store. Shelf on one side, stove on the other.</h2><p class="lead">The buyer who collects your soup on Saturday needs crayfish on Tuesday. On Eki they find both in the same store, under your name.</p>
<dl><div><dt>Turn a dish into a kit</dt><dd>Selling egusi soup? Bundle the egusi, crayfish and stockfish for buyers who’d rather cook it themselves.</dd></div><div><dt>Start with one, add the other later</dt><dd>Your store, buyers and earnings stay exactly where they are.</dd></div><div><dt>See every order together</dt><dd>What to pack, what to cook and who’s collecting, on one screen.</dd></div></dl></div>
<div class="pair" tabindex="0" role="group" aria-label="Eki app screens">
<div class="ph" data-shot="store"><div class="sc"><div class="st">9:41<i></i></div><div class="pic" id="sp" style="background-image:url({{egusi_cooked.webp}})"></div><div class="t">Mama T’s Kitchen</div><div class="g">Nigerian home cooking and foodstuff</div><div class="tab"><button type="button" aria-pressed="true" data-t="m">Meals &amp; experiences</button><button type="button" aria-pressed="false" data-t="f">Foodstuffs</button></div><div id="list"><div class="note">Next cooking day: Sat 14 Feb. 8 of 20 left.</div><div class="row"><img src="{{egusi_cooked.webp}}" alt=""><div><b>Egusi soup</b><span class="g">from £12</span></div></div><div class="row"><img src="{{rice_cooked.webp}}" alt=""><div><b>Jollof rice tray</b><span class="g">£45</span></div></div></div><div class="go">Follow</div></div></div>
<div class="ph" data-shot="kit"><div class="sc"><div class="st">9:41<i></i></div><div class="t">Sell the ingredients for Egusi soup</div><div class="g">Some buyers would rather cook it themselves. Pick from your foodstuff listings.</div><div style="margin:12px 0"><div class="tick">Ground egusi, 1.2 kg<span>£7.20</span></div><div class="tick">Crayfish, 300 g<span>£4.50</span></div><div class="tick">Stockfish, 4 pieces<span>£8.00</span></div><div class="tick no">Palm oil, 1 L<span>£3.50</span></div></div><div class="row"><div><span class="g">Kit name</span><b>Egusi soup kit</b></div></div><div class="row"><div><span class="g">Serves</span><b>6</b></div><div><span class="g">Price</span><b>£19.00</b></div></div><div class="go">Publish kit</div></div></div>
</div></div></section>

<style>
.week h2,.week .lead{margin-bottom:18px}.week .w{padding-bottom:30px}
.days{display:grid;grid-template-columns:repeat(6,1fr);color:#fff}
.days li{padding:26px clamp(14px,1.8vw,30px) 40px;min-height:330px;display:flex;flex-direction:column}
.days b{font-size:clamp(30px,3.6vw,56px);letter-spacing:-.045em;line-height:1;font-weight:850}.days p{margin-top:auto;font-size:16px;line-height:1.42}.days strong{display:block;font-size:18px;line-height:1.2;margin-bottom:6px}
.f{background:var(--deep)}.h{background:var(--oil)}
.key{font-size:15px;color:var(--mute);padding-top:16px}
@media(max-width:900px){.days{grid-template-columns:1fr}.days li{min-height:0;display:grid;grid-template-columns:84px 1fr;gap:12px;padding:20px;align-items:start}.days p{margin:0}}
</style>
<section class="week" aria-labelledby="wk"><div class="w"><h2 id="wk">A week with both sides open</h2><p class="lead">Foodstuff keeps money moving between cooking days. Cooking days bring buyers back for foodstuff.</p></div>
<ol class="days"><li class="f"><b>Mon</b><p><strong>Pack</strong>Ground egusi and stockfish go out by courier.</p></li><li class="h"><b>Tue</b><p><strong>Open the pot</strong>You publish Saturday’s cooking day with 20 portions.</p></li><li class="h"><b>Thu</b><p><strong>Orders close</strong>You know exactly what’s paid for, so you buy only what you’ll cook.</p></li><li class="f"><b>Fri</b><p><strong>Repeat baskets</strong>Your monthly foodstuff subscribers’ orders are ready to pack.</p></li><li class="h"><b>Sat</b><p><strong>Cook</strong>Buyers show their code and collect between 2 and 4 pm.</p></li><li class="f"><b>Sun</b><p><strong>Sell the kit</strong>Ada loved the soup. She orders the ingredients to make it herself.</p></li></ol>
<p class="w key">An example week. Green days are foodstuff, orange days are home cooking.</p></section>

<style>
.side{color:#fff;position:relative;overflow:hidden}.side .w{position:relative;display:grid;gap:44px}
.side .lead{margin-top:22px}.side>img{position:absolute;width:min(760px,62vw);max-width:none;top:50%;transform:translateY(-50%)}
#foodstuffs{background:var(--deep);margin-top:clamp(72px,9vw,136px)}#foodstuffs>img{left:max(-300px,-26vw)}#foodstuffs .w{padding-left:min(44%,520px)}
#homecook{background:var(--oil)}#homecook>img{right:max(-300px,-26vw)}#homecook .w{padding-right:min(40%,480px)}
.caps{display:grid;grid-template-columns:1fr 1fr;gap:30px 40px}.caps p{margin-top:6px;opacity:.92}
.menu li{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.15fr);gap:4px 28px;align-items:baseline;border-top:1.5px solid rgba(255,255,255,.45);padding:15px 0}.menu li:last-child{border-bottom:1.5px solid rgba(255,255,255,.45)}
.menu h3{font-size:clamp(23px,2.5vw,33px);letter-spacing:-.03em;font-weight:800}
@media(max-width:820px){.side>img{position:static;transform:none;width:124vw;margin:-34vw 0 0}#foodstuffs>img{margin-left:-46vw}#homecook>img{margin-left:22vw}.side{padding-top:0}#foodstuffs .w,#homecook .w{padding:36px 0 0}.caps{grid-template-columns:1fr;gap:22px}.menu li{grid-template-columns:1fr}}
</style>
<section class="side on band" id="foodstuffs"><img src="{{rice_raw.webp}}" alt="" loading="lazy"><div class="w"><div><h2>Foodstuffs: a proper shop for what’s on your shelf</h2><p class="lead">Garri, egusi, palm oil, crayfish, yam flour, stockfish. List it once, set your delivery, and share it anywhere your buyers already talk to you.</p></div>
<div class="caps"><div><h3>A store that answers for you</h3><p>Prices, sizes, stock and delivery are clear before anyone messages.</p></div><div><h3>Foodstuff subscriptions</h3><p>Buyers choose a regular basket. You get orders you can plan for.</p></div><div><h3>Community Buy</h3><p>Families and groups pool their orders, so you can sell in bulk.</p></div><div><h3>Payment comes with the order</h3><p>Every payment is recorded on Eki. No screenshots to check.</p></div></div><div class="stores"><a class="btn" href="https://apps.apple.com/app/id6776307497"><small>Download on the</small>App Store</a><a class="btn" href="https://play.google.com/store/apps/details?id=com.ekiapp.mobile"><small>Get it on</small>Google Play</a></div></div></section>

<section class="side on band" id="homecook"><img src="{{rice_cooked.webp}}" alt="" loading="lazy"><div class="w"><div><h2>Home Cook: get paid before you light the stove</h2><p class="lead">People already ask when you’re cooking next. Give them a date, a menu and a way to pay. Then cook for the orders you have.</p></div>
<ul class="menu"><li><h3>Cooking days</h3><p>Pick a day, set your portions, close orders when you’re ready.</p></li><li><h3>Made to order</h3><p>Say which days you cook and how much notice you need.</p></li><li><h3>Party orders</h3><p>Trays and coolers for birthdays, weddings and naming days.</p></li><li><h3>Ready-made meals</h3><p>Soups and stews, portioned and ready to reheat.</p></li><li><h3>Private chef</h3><p>Send a quote, take a deposit, cook in their kitchen.</p></li><li><h3>Dining experiences</h3><p>Host a supper club and sell the seats.</p></li></ul><div class="stores"><a class="btn" href="https://apps.apple.com/app/id6776307497"><small>Download on the</small>App Store</a><a class="btn" href="https://play.google.com/store/apps/details?id=com.ekiapp.mobile"><small>Get it on</small>Google Play</a></div></div></section>

<style>
.day .w{display:grid;grid-template-columns:auto 1fr;gap:56px clamp(40px,8vw,130px);align-items:center}.day .lead{margin:22px 0 36px}
.day ul{display:grid;grid-template-columns:1fr 1fr;gap:28px 40px}.day li p{color:var(--mute);margin-top:4px}
.day .h4{font-weight:600;color:#5f6672;margin:7px 0 5px}
@media(max-width:820px){.day .w{grid-template-columns:1fr}.day .ph{order:2;justify-self:center}.day ul{grid-template-columns:1fr;gap:20px}}
</style>
<section class="day band"><div class="w"><div class="ph" data-shot="today"><div class="sc"><div class="st">9:41<i></i></div><div class="t">Today, Saturday 14 Feb</div><div class="tab"><span class="y">All</span><span>Foodstuffs</span><span>Meals</span></div><div class="h4">To prepare</div><div class="row"><div><b>Egusi soup 2 L with goat</b><span class="g">12 portions</span></div></div><div class="h4">To pack</div><div class="row"><div><b>Order #4819</b><span class="g">Ground egusi, stockfish</span></div></div><div class="h4">To send or hand over</div><div class="row"><div><b>2–4 pm</b><span class="g">5 collections</span></div></div><div class="row"><div><b>4–6 pm</b><span class="g">4 deliveries</span></div></div><div class="h4">Needs you</div><div class="row"><div><b>2 orders to accept</b></div></div></div></div>
<div><h2>Open the app. Know what today needs.</h2><p class="lead">Your kitchen runs on what’s in your head. Eki writes it down for you.</p><ul><li><h3>Preparation list</h3><p>Every portion, protein and extra, added up.</p></li><li><h3>Shopping list</h3><p>Worked out from the orders you’ve taken.</p></li><li><h3>Meal labels</h3><p>Name, allergens and storage, ready to print.</p></li><li><h3>Collection codes</h3><p>The right pot goes to the right person.</p></li></ul></div></div></section>

<style>
#grow{background:var(--mist)}#grow .lead{margin-top:22px}
.msgs{display:grid;grid-template-columns:repeat(3,1fr);gap:clamp(24px,3.4vw,52px);margin-top:54px}
.msgs figure{background:var(--green);color:#fff;border-radius:26px 26px 26px 6px;padding:24px;font-size:20px;line-height:1.35;letter-spacing:-.01em;min-height:176px}.msgs h3{margin:22px 0 6px}.msgs p{color:#46504b}
@media(max-width:820px){.msgs{grid-template-columns:1fr;gap:36px;margin-top:40px}.msgs figure{min-height:0}}
</style>
<section class="band" id="grow"><div class="w"><h2>You did the cooking. Eki does the reminding.</h2><p class="lead">Buyers get busy and forget. Eki keeps in touch for you, in your store’s name.</p>
<div class="msgs"><div><figure>You left ground egusi and crayfish in your basket. Still need them?</figure><h3>Cart recovery</h3><p>A nudge for buyers who got busy at checkout.</p></div><div><figure>Your garri is probably running low. Order the same again?</figure><h3>Smart Reorder</h3><p>Regulars hear from you around the time they usually restock.</p></div><div><figure>Egusi soup is back this Saturday. You asked us to tell you.</figure><h3>Waitlist</h3><p>Sold out? Buyers join the list and hear when you cook it again.</p></div></div></div></section>

<style>
.start h2{max-width:14em}.start ol{display:grid;grid-template-columns:repeat(4,1fr);gap:30px;margin:52px 0 44px;counter-reset:n}
.start li{counter-increment:n;border-top:4px solid var(--green);padding-top:18px}.start li:nth-child(even){border-color:var(--oil)}.start li::before{content:counter(n);font-size:54px;font-weight:850;letter-spacing:-.05em;line-height:1;display:block;margin-bottom:22px}.start li p{color:var(--mute);margin-top:6px}
.foot{display:flex;flex-wrap:wrap;gap:20px 34px;align-items:center}.foot a:not(.btn){font-weight:600;text-underline-offset:4px;padding:10px 0}
@media(max-width:820px){.start ol{grid-template-columns:1fr;gap:26px;margin:38px 0}.start li{display:grid;grid-template-columns:56px 1fr;column-gap:8px}.start li::before{grid-row:1/3;font-size:44px}}
</style>
<section class="start band"><div class="w"><h2>From download to open store in four steps</h2><ol><li><h3>Download Eki</h3><p>Create your free account on iPhone or Android.</p></li><li><h3>Choose what you sell</h3><p>Foodstuffs, Home Cook or both.</p></li><li><h3>Add your first listing</h3><p>A photo, a price and how buyers will get it.</p></li><li><h3>Share your link</h3><p>Send it to the buyers you already have. Kitchens are checked before their meals go on sale.</p></li></ol><div class="foot"><div class="stores"><a class="btn" href="https://apps.apple.com/app/id6776307497"><small>Download on the</small>App Store</a><a class="btn" href="https://play.google.com/store/apps/details?id=com.ekiapp.mobile"><small>Get it on</small>Google Play</a></div><a href="/help">Want a hand? Our team will help you set up</a></div></div></section>

<style>
#buyers{background:var(--yellow);overflow:hidden;position:relative}#buyers .w{display:grid;grid-template-columns:1.1fr 1fr;gap:40px 70px;align-items:center}#buyers .lead{margin:22px 0 28px}
#buyers ul{display:grid;gap:12px;margin-bottom:34px;font-weight:600;font-size:18px}#buyers img{width:min(640px,100%);justify-self:end}
@media(max-width:820px){#buyers .w{grid-template-columns:1fr}#buyers img{justify-self:center;width:88%}}
</style>
<section class="band" id="buyers"><div class="w"><div><h2>Here to eat? Bring home closer.</h2><p class="lead">Buy the foodstuff you grew up with, or order the meal you’ve been missing, from sellers you choose to follow.</p><ul><li>Know when your favourite cook opens orders</li><li>Pay in the app and follow your order to the door</li><li>Order the same again without scrolling old chats</li></ul><div class="stores"><a class="btn" href="https://apps.apple.com/app/id6776307497"><small>Download on the</small>App Store</a><a class="btn" href="https://play.google.com/store/apps/details?id=com.ekiapp.mobile"><small>Get it on</small>Google Play</a></div></div><img src="{{plantain_cooked.webp}}" alt="Enamel bowl of golden fried plantain" loading="lazy"></div></section>

<style>
.faq .w{display:grid;grid-template-columns:1fr 1.7fr;gap:36px 80px}.faq details{border-bottom:1px solid #cfd3d8}.faq summary{cursor:pointer;font-size:20px;font-weight:650;letter-spacing:-.012em;padding:20px 40px 20px 0;list-style:none;position:relative}.faq summary::-webkit-details-marker{display:none}.faq summary::after{content:"";position:absolute;right:8px;top:27px;width:11px;height:11px;border:solid;border-width:0 2.5px 2.5px 0;transform:rotate(45deg)}.faq [open] summary::after{transform:translateY(5px) rotate(225deg)}.faq details p{padding:0 40px 24px 0;color:#444b55;max-width:40em}
@media(max-width:820px){.faq .w{grid-template-columns:1fr}}
</style>
<section class="faq band" id="faq"><div class="w"><h2>Before you download</h2><div>
<details open><summary>Do I have to sell both?</summary><p>No. Start with foodstuffs or home cooking and add the other whenever you like. Your store link stays the same.</p></details>
<details><summary>I already sell on WhatsApp and Instagram. Why do I need Eki?</summary><p>Keep using them. They’re where your buyers are. Eki gives you one link to send, so orders, payments and delivery details stop getting lost in the chat.</p></details>
<details><summary>Can I sell food cooked in my own kitchen?</summary><p>That depends on where you live. Food rules differ between countries, states and councils, and you’re responsible for meeting yours. Home Cook has its own checks, and buyers see your meals once you’re approved.</p></details>
<details><summary>Do my buyers need the app?</summary><p>No. They can open your link and order in a web browser. The app makes it easier to follow you, track orders and buy again.</p></details>
<details><summary>Where can I use Eki?</summary><p>Eki is made for food sellers in the UK, Europe, the USA, Canada and Australia. The app shows what you can switch on where you live.</p></details>
</div></div></section>

<style>
.end{color:#fff;background:linear-gradient(90deg,var(--deep) 50%,var(--oil) 50%)}.end .w{display:grid;justify-items:center;text-align:center;gap:26px}.end h2{font-size:clamp(46px,9vw,124px);letter-spacing:-.055em;font-weight:850;line-height:.92}
.end .stores{justify-content:center}.qr{width:148px;height:148px;border-radius:12px;display:block}.scan{display:flex;align-items:center;gap:20px;text-align:left;background:#fff;color:var(--ink);border-radius:20px;padding:12px 28px 12px 12px;font-weight:600;max-width:400px}
@media(max-width:820px){.scan{display:none}}
</style>
<section class="end on band" id="get"><div class="w"><h2>African food means business.</h2><p class="lead">The food is already world-class. Give the business the same treatment.</p><div class="stores"><a class="btn" href="https://apps.apple.com/app/id6776307497"><small>Download on the</small>App Store</a><a class="btn" href="https://play.google.com/store/apps/details?id=com.ekiapp.mobile"><small>Get it on</small>Google Play</a></div><div class="scan"><svg class="qr" viewBox="0 0 29 29" role="img" aria-label="QR code that opens culinarytales.app"><rect width="29" height="29" fill="#fff"/><path d="M2 2h1v1h-1zM3 2h1v1h-1zM4 2h1v1h-1zM5 2h1v1h-1zM6 2h1v1h-1zM7 2h1v1h-1zM8 2h1v1h-1zM11 2h1v1h-1zM18 2h1v1h-1zM20 2h1v1h-1zM21 2h1v1h-1zM22 2h1v1h-1zM23 2h1v1h-1zM24 2h1v1h-1zM25 2h1v1h-1zM26 2h1v1h-1zM2 3h1v1h-1zM8 3h1v1h-1zM12 3h1v1h-1zM14 3h1v1h-1zM17 3h1v1h-1zM20 3h1v1h-1zM26 3h1v1h-1zM2 4h1v1h-1zM4 4h1v1h-1zM5 4h1v1h-1zM6 4h1v1h-1zM8 4h1v1h-1zM10 4h1v1h-1zM11 4h1v1h-1zM12 4h1v1h-1zM13 4h1v1h-1zM16 4h1v1h-1zM17 4h1v1h-1zM18 4h1v1h-1zM20 4h1v1h-1zM22 4h1v1h-1zM23 4h1v1h-1zM24 4h1v1h-1zM26 4h1v1h-1zM2 5h1v1h-1zM4 5h1v1h-1zM5 5h1v1h-1zM6 5h1v1h-1zM8 5h1v1h-1zM10 5h1v1h-1zM12 5h1v1h-1zM15 5h1v1h-1zM16 5h1v1h-1zM17 5h1v1h-1zM18 5h1v1h-1zM20 5h1v1h-1zM22 5h1v1h-1zM23 5h1v1h-1zM24 5h1v1h-1zM26 5h1v1h-1zM2 6h1v1h-1zM4 6h1v1h-1zM5 6h1v1h-1zM6 6h1v1h-1zM8 6h1v1h-1zM10 6h1v1h-1zM14 6h1v1h-1zM15 6h1v1h-1zM18 6h1v1h-1zM20 6h1v1h-1zM22 6h1v1h-1zM23 6h1v1h-1zM24 6h1v1h-1zM26 6h1v1h-1zM2 7h1v1h-1zM8 7h1v1h-1zM10 7h1v1h-1zM12 7h1v1h-1zM13 7h1v1h-1zM14 7h1v1h-1zM16 7h1v1h-1zM17 7h1v1h-1zM18 7h1v1h-1zM20 7h1v1h-1zM26 7h1v1h-1zM2 8h1v1h-1zM3 8h1v1h-1zM4 8h1v1h-1zM5 8h1v1h-1zM6 8h1v1h-1zM7 8h1v1h-1zM8 8h1v1h-1zM10 8h1v1h-1zM12 8h1v1h-1zM14 8h1v1h-1zM16 8h1v1h-1zM18 8h1v1h-1zM20 8h1v1h-1zM21 8h1v1h-1zM22 8h1v1h-1zM23 8h1v1h-1zM24 8h1v1h-1zM25 8h1v1h-1zM26 8h1v1h-1zM10 9h1v1h-1zM14 9h1v1h-1zM17 9h1v1h-1zM2 10h1v1h-1zM4 10h1v1h-1zM5 10h1v1h-1zM6 10h1v1h-1zM7 10h1v1h-1zM8 10h1v1h-1zM11 10h1v1h-1zM13 10h1v1h-1zM15 10h1v1h-1zM16 10h1v1h-1zM18 10h1v1h-1zM20 10h1v1h-1zM21 10h1v1h-1zM22 10h1v1h-1zM23 10h1v1h-1zM24 10h1v1h-1zM3 11h1v1h-1zM4 11h1v1h-1zM5 11h1v1h-1zM7 11h1v1h-1zM9 11h1v1h-1zM11 11h1v1h-1zM13 11h1v1h-1zM18 11h1v1h-1zM19 11h1v1h-1zM21 11h1v1h-1zM25 11h1v1h-1zM2 12h1v1h-1zM3 12h1v1h-1zM4 12h1v1h-1zM6 12h1v1h-1zM7 12h1v1h-1zM8 12h1v1h-1zM10 12h1v1h-1zM13 12h1v1h-1zM14 12h1v1h-1zM16 12h1v1h-1zM17 12h1v1h-1zM19 12h1v1h-1zM20 12h1v1h-1zM21 12h1v1h-1zM22 12h1v1h-1zM23 12h1v1h-1zM25 12h1v1h-1zM26 12h1v1h-1zM3 13h1v1h-1zM5 13h1v1h-1zM7 13h1v1h-1zM9 13h1v1h-1zM11 13h1v1h-1zM12 13h1v1h-1zM13 13h1v1h-1zM14 13h1v1h-1zM16 13h1v1h-1zM19 13h1v1h-1zM20 13h1v1h-1zM26 13h1v1h-1zM2 14h1v1h-1zM4 14h1v1h-1zM8 14h1v1h-1zM13 14h1v1h-1zM14 14h1v1h-1zM15 14h1v1h-1zM16 14h1v1h-1zM17 14h1v1h-1zM18 14h1v1h-1zM19 14h1v1h-1zM20 14h1v1h-1zM22 14h1v1h-1zM24 14h1v1h-1zM25 14h1v1h-1zM26 14h1v1h-1zM2 15h1v1h-1zM3 15h1v1h-1zM4 15h1v1h-1zM5 15h1v1h-1zM6 15h1v1h-1zM9 15h1v1h-1zM10 15h1v1h-1zM11 15h1v1h-1zM12 15h1v1h-1zM16 15h1v1h-1zM18 15h1v1h-1zM21 15h1v1h-1zM23 15h1v1h-1zM25 15h1v1h-1zM2 16h1v1h-1zM4 16h1v1h-1zM5 16h1v1h-1zM6 16h1v1h-1zM7 16h1v1h-1zM8 16h1v1h-1zM10 16h1v1h-1zM13 16h1v1h-1zM14 16h1v1h-1zM15 16h1v1h-1zM17 16h1v1h-1zM18 16h1v1h-1zM19 16h1v1h-1zM21 16h1v1h-1zM22 16h1v1h-1zM23 16h1v1h-1zM25 16h1v1h-1zM26 16h1v1h-1zM2 17h1v1h-1zM4 17h1v1h-1zM9 17h1v1h-1zM10 17h1v1h-1zM11 17h1v1h-1zM13 17h1v1h-1zM16 17h1v1h-1zM17 17h1v1h-1zM20 17h1v1h-1zM21 17h1v1h-1zM22 17h1v1h-1zM26 17h1v1h-1zM2 18h1v1h-1zM5 18h1v1h-1zM6 18h1v1h-1zM8 18h1v1h-1zM11 18h1v1h-1zM13 18h1v1h-1zM14 18h1v1h-1zM15 18h1v1h-1zM17 18h1v1h-1zM18 18h1v1h-1zM19 18h1v1h-1zM20 18h1v1h-1zM21 18h1v1h-1zM22 18h1v1h-1zM24 18h1v1h-1zM10 19h1v1h-1zM14 19h1v1h-1zM15 19h1v1h-1zM17 19h1v1h-1zM18 19h1v1h-1zM22 19h1v1h-1zM23 19h1v1h-1zM2 20h1v1h-1zM3 20h1v1h-1zM4 20h1v1h-1zM5 20h1v1h-1zM6 20h1v1h-1zM7 20h1v1h-1zM8 20h1v1h-1zM11 20h1v1h-1zM14 20h1v1h-1zM15 20h1v1h-1zM16 20h1v1h-1zM18 20h1v1h-1zM20 20h1v1h-1zM22 20h1v1h-1zM24 20h1v1h-1zM25 20h1v1h-1zM26 20h1v1h-1zM2 21h1v1h-1zM8 21h1v1h-1zM10 21h1v1h-1zM14 21h1v1h-1zM18 21h1v1h-1zM22 21h1v1h-1zM23 21h1v1h-1zM25 21h1v1h-1zM26 21h1v1h-1zM2 22h1v1h-1zM4 22h1v1h-1zM5 22h1v1h-1zM6 22h1v1h-1zM8 22h1v1h-1zM10 22h1v1h-1zM15 22h1v1h-1zM16 22h1v1h-1zM17 22h1v1h-1zM18 22h1v1h-1zM19 22h1v1h-1zM20 22h1v1h-1zM21 22h1v1h-1zM22 22h1v1h-1zM24 22h1v1h-1zM2 23h1v1h-1zM4 23h1v1h-1zM5 23h1v1h-1zM6 23h1v1h-1zM8 23h1v1h-1zM10 23h1v1h-1zM13 23h1v1h-1zM17 23h1v1h-1zM18 23h1v1h-1zM19 23h1v1h-1zM20 23h1v1h-1zM22 23h1v1h-1zM23 23h1v1h-1zM24 23h1v1h-1zM25 23h1v1h-1zM26 23h1v1h-1zM2 24h1v1h-1zM4 24h1v1h-1zM5 24h1v1h-1zM6 24h1v1h-1zM8 24h1v1h-1zM10 24h1v1h-1zM12 24h1v1h-1zM14 24h1v1h-1zM18 24h1v1h-1zM23 24h1v1h-1zM24 24h1v1h-1zM26 24h1v1h-1zM2 25h1v1h-1zM8 25h1v1h-1zM11 25h1v1h-1zM14 25h1v1h-1zM16 25h1v1h-1zM17 25h1v1h-1zM18 25h1v1h-1zM21 25h1v1h-1zM22 25h1v1h-1zM23 25h1v1h-1zM26 25h1v1h-1zM2 26h1v1h-1zM3 26h1v1h-1zM4 26h1v1h-1zM5 26h1v1h-1zM6 26h1v1h-1zM7 26h1v1h-1zM8 26h1v1h-1zM10 26h1v1h-1zM11 26h1v1h-1zM15 26h1v1h-1zM16 26h1v1h-1zM19 26h1v1h-1zM20 26h1v1h-1zM21 26h1v1h-1zM22 26h1v1h-1zM23 26h1v1h-1zM24 26h1v1h-1zM25 26h1v1h-1zM26 26h1v1h-1z" fill="#101010" shape-rendering="crispEdges"/></svg><span>On a computer? Scan to open Eki on your phone.</span></div></div></section>
</main>
<style>
footer{background:var(--mist);padding:clamp(48px,6vw,84px) 0 48px}
.fg{display:grid;grid-template-columns:repeat(4,1fr) auto;gap:44px 32px;margin-top:40px}
.fg h2{font-size:15px;line-height:1.3;letter-spacing:.09em;font-weight:700;text-transform:uppercase;margin-bottom:10px}
.fg li a{display:inline-block;padding:9px 0;text-decoration:none;line-height:1.5}.fg a:hover{text-decoration:underline;text-underline-offset:4px}
.fg .btn{border-radius:12px;padding:8px 20px;flex:none}.fg .btn:hover{text-decoration:none}.fg .also{margin-top:16px}.fg .also a{text-underline-offset:4px;padding:10px 0}
footer .c{margin-top:48px;font-size:15px;color:var(--mute)}
@media(max-width:1000px){.fg{grid-template-columns:1fr 1fr;gap:44px 24px}}
</style>
<footer><div class="w"><a class="logo" href="#top" aria-label="Eki, back to top"><img src="{{logo-green.webp}}" alt="Eki" width="156" height="92"></a><div class="fg">
<div><h2>Explore</h2><ul><li><a href="#foodstuffs">Foodstuffs</a></li><li><a href="#homecook">Home Cook</a></li><li><a href="#grow">Grow your sales</a></li><li><a href="#buyers">For buyers</a></li><li><a href="/store">Browse stores</a></li></ul></div>
<div><h2>Help</h2><ul><li><a href="#faq">FAQ</a></li><li><a href="/help">Help centre</a></li><li><a href="mailto:adminandy@eki.app">Contact</a></li><li><a href="/find-order">Find my order</a></li></ul></div>
<div><h2>Connect</h2><ul><li><a href="https://www.instagram.com/joineki">Instagram</a></li><li><a href="mailto:andy@culinarytales.app">Partner with us</a></li></ul></div>
<div><h2>Legal</h2><ul><li><a href="/terms">Terms of Service</a></li><li><a href="/privacy">Privacy Policy</a></li><li><a href="/account-deletion">Delete account</a></li></ul></div>
<div><a class="btn" href="https://apps.apple.com/app/id6776307497"><small>Download on the</small>App Store</a><p class="also">Also available on <a href="https://play.google.com/store/apps/details?id=com.ekiapp.mobile">Google Play</a>.</p></div>
</div><p class="c">© 2026 Eki by Culinary Tales. All rights reserved.<br>Stores, names and prices in the app screens are examples.</p></div></footer>

<script>{
const P={{PICTURES}},$=i=>document.getElementById(i),hero=$('hero'),all=(s,f)=>document.querySelectorAll(s).forEach(f);
const press=(s,b)=>all(s,e=>e.setAttribute('aria-pressed',e===b));
const set=()=>hero.style.setProperty('--p',$('seam').value/100);
$('seam').addEventListener('input',set);set();
const D={egusi:['egusi.','soup.','raw egusi seeds','cooked egusi soup'],rice:['rice.','jollof.','raw long-grain rice','jollof rice'],plantain:['plantain.','dodo.','ripe plantains','fried plantain']};
all('.dish button',b=>b.addEventListener('click',()=>{const k=b.dataset.d,d=D[k];press('.dish button',b);$('rw').textContent=d[0];$('cw').textContent=d[1];$('ri').src=P[k+'_raw'];$('ci').src=P[k+'_cooked'];$('ri').alt='Enamel bowl of '+d[2];$('ci').alt='The same bowl filled with '+d[3]}));
const row=(i,n,p)=>'<div class="row"><img src="'+P[i]+'" alt=""><div><b>'+n+'</b><span class="g">'+p+'</span></div></div>';
const T={m:$('list').innerHTML,f:row('egusi_raw','Ground egusi, 1 kg','£6.50')+row('rice_raw','Long-grain rice, 5 kg','£11.00')+row('plantain_raw','Ripe plantain, 6 pieces','£4.20')};
all('.tab button',b=>b.addEventListener('click',()=>{press('.tab button',b);$('list').innerHTML=T[b.dataset.t];$('sp').style.backgroundImage='url('+P[b.dataset.t==='m'?'egusi_cooked':'rice_raw']+')'}));
const u=navigator.userAgent,L=/iPhone|iPad|iPod/.test(u)?'https://apps.apple.com/app/id6776307497':/Android/.test(u)?'https://play.google.com/store/apps/details?id=com.ekiapp.mobile':'#get';
all('[data-store]',a=>a.href=L);
}</script></body></html>
`;
