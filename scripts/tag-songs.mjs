// Finds songs in the league sheet that have no year/genre on the site and looks them up.
// Runs daily from .github/workflows/tag-songs.yml. Writes song-tags.json, which index.html reads.
// Existing entries are never overwritten. "check": true marks a lookup worth a human look.
import fs from 'node:fs';

const html = fs.readFileSync('index.html', 'utf8');
const CSV_URL = process.env.CSV_URL || html.match(/const CSV_URL = '([^']+)'/)[1];
const known = JSON.parse(html.match(/<script id="ml-audio"[^>]*>(.*?)<\/script>/s)[1]);
const FILE = 'song-tags.json';
const tags = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
const UA = {'User-Agent': 'xfpl-music-league/1.0 (https://xfplmusicleague.com)'};
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const parseCSV = t => {
  const out = []; let row = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f.replace(/\r$/, '')); out.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); out.push(row); }
  return out;
};
const key = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, '');
const base = t => t.replace(/\s*[([][^)\]]*[)\]]/g, '').replace(/\s+-\s+.*$/, '').trim() || t;
const VERSION = /\b(live|remaster(ed)?|remix|mix|version|edit|acoustic|demo|unplugged)\b/i;
// Apple's store genres, renamed to words the site's genre families recognize.
const GENRE = {'alternative': 'alternative rock', 'hip-hop/rap': 'hip hop', 'r&b/soul': 'soul', 'singer/songwriter': 'singer-songwriter', 'dance': 'dance'};
const sameArtist = (a, b) => { const x = key(a), y = key(b); return !!x && !!y && (x === y || (Math.min(x.length, y.length) > 3 && (x.includes(y) || y.includes(x)))); };

const getJSON = async url => {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, {headers: UA}).catch(() => null);
    if (r && r.ok) return r.json();
    await sleep(4000 * (i + 1));
  }
  return null;
};
const apple = async (title, artist) => {
  const j = await getJSON('https://itunes.apple.com/search?media=music&entity=song&limit=25&term=' + encodeURIComponent(base(title) + ' ' + artist));
  const hits = (j?.results || []).filter(x => sameArtist(x.artistName, artist) && key(base(x.trackName)) === key(base(title)) && x.releaseDate);
  if (!hits.length) return null;
  const first = hits.slice().sort((a, b) => a.releaseDate < b.releaseDate ? -1 : 1)[0];
  const g = (hits.find(x => x.primaryGenreName) || {}).primaryGenreName?.toLowerCase() || '';
  return {year: +first.releaseDate.slice(0, 4), seconds: Math.round((hits[0].trackTimeMillis || 0) / 1000), genre: GENRE[g] || g};
};
const brainz = async (title, artist) => {
  const esc = s => s.replace(/["\\]/g, ' ');
  const j = await getJSON('https://musicbrainz.org/ws/2/recording?fmt=json&limit=25&query=' + encodeURIComponent('recording:"' + esc(base(title)) + '" AND artist:"' + esc(artist) + '"'));
  const hits = (j?.recordings || []).filter(x => (x['artist-credit'] || []).some(c => sameArtist(c.name, artist)) && key(base(x.title)) === key(base(title)));
  const years = hits.map(x => +(x['first-release-date'] || '').slice(0, 4)).filter(y => y > 1900);
  if (!years.length) return null;
  const g = hits.flatMap(x => x.tags || []).sort((a, b) => b.count - a.count).slice(0, 4).map(t => t.name);
  return {year: Math.min(...years), genre: g.join(',')};
};

const csv = await fetch(CSV_URL, {headers: UA}); if (!csv.ok) throw new Error('Sheet returned ' + csv.status);
const rows = parseCSV(await csv.text()).slice(1).filter(r => /^\d+$/.test((r[0] || '').trim()) && (r[4] || '').trim() && (r[7] || '').trim());
if (rows.length < 1000) throw new Error('Sheet looks incomplete: ' + rows.length + ' songs');
// An entry only counts while its title still matches the sheet, in case a row was changed.
const todo = rows.filter(r => { const id = r[0].trim(), t = tags[id]; return !known[id] && !(t && key(t.title) === key(r[4])); });
console.log(rows.length + ' songs in the sheet, ' + todo.length + ' to look up');
let added = 0;
for (const r of todo.slice(0, 60)) {
  const id = r[0].trim(), title = r[4].trim(), artist = (r[5] || '').trim();
  const a = await apple(title, artist); await sleep(3200);
  const b = await brainz(title, artist); await sleep(1200);
  if (!a && !b) { console.log('  not found: ' + title + ' - ' + artist); continue; }
  const odd = VERSION.test(title.replace(base(title), ''));
  const year = a && b && !odd ? Math.min(a.year, b.year) : (a || b).year;
  const t = {title, artist, year, genre: a?.genre || b?.genre || '', source: [a && 'apple', b && 'musicbrainz'].filter(Boolean).join('+')};
  if (a?.seconds) t.seconds = a.seconds;
  if (odd || !t.genre || (a && b && Math.floor(a.year / 10) !== Math.floor(b.year / 10))) t.check = true;
  tags[id] = t; added++;
  console.log('  ' + title + ' - ' + artist + ': ' + t.year + ', ' + (t.genre || 'no genre') + (t.check ? ' (check)' : ''));
}
if (added) fs.writeFileSync(FILE, '{\n' + Object.entries(tags).map(([k, v]) => JSON.stringify(k) + ': ' + JSON.stringify(v)).join(',\n') + '\n}\n');
console.log('Added ' + added);
