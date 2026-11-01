#!/usr/bin/env node
'use strict';

// Publishes the clue photo: copies it beside index.html as photo.jpg (or
// photo.png) with its metadata removed, points the page at it with a fresh
// version so no phone shows a cached older picture, commits only the page and
// the photo, pushes, and waits until GitHub Pages serves it. Run by "Publish clue photo.bat"; needs git with push access to
// GG4G-Labs/GG4G-Clue, which Git for Windows' credential manager remembers
// after the first push.
//
//   node publish.js <photo.jpg|photo.png>

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const HERE = __dirname;
const SITE = 'https://gg4g-labs.github.io/GG4G-Clue/';
const BIG_MB = 8;
const AUTHOR_NAME = 'GG4G Labs';
const AUTHOR_EMAIL = '230208165+retrog-dev@users.noreply.github.com';

function fail(msg) {
  console.error('\n  ' + msg + '\n');
  process.exit(1);
}
function git(...args) {
  return execFileSync('git', args, { cwd: HERE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}


// THIS REPO IS PUBLIC. Two things must never reach it by accident:
//
// 1. Other files. Only the page and the photo are committed, named one by one,
//    never `git add -A`: a Thumbs.db, desktop.ini or anything else left in this
//    folder would otherwise go out with the photo. .gitignore whitelists the
//    same files as a second line of defence, and the commit is refused if
//    anything else is staged.
// 2. The photo's metadata. A phone photo carries EXIF: GPS position, the time,
//    the phone's make and model. The copy keeps only the image itself and its
//    rotation (the EXIF Orientation tag), because browsers rotate a phone
//    photo by that tag and a photo without it can show sideways.
const COMMITTED = ['index.html', 'photo.jpg', 'photo.png'];

// The EXIF Orientation (1-8) in a JPEG APP1 Exif payload, or null.
function exifOrientation(seg) {
  if (seg.length < 14 || seg.toString('latin1', 0, 6) !== 'Exif\0\0') return null;
  const t = seg.subarray(6);
  const le = t.toString('latin1', 0, 2) === 'II';
  if (!le && t.toString('latin1', 0, 2) !== 'MM') return null;
  const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  try {
    const ifd = u32(4);
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (u16(e) === 0x0112) {
        const v = u16(e + 8);
        return v >= 1 && v <= 8 ? v : null;
      }
    }
  } catch (e) { /* a broken block: no orientation */ }
  return null;
}

// A minimal APP1 Exif segment holding only the Orientation tag.
function orientationSegment(v) {
  const b = Buffer.alloc(2 + 2 + 32);
  b.writeUInt16BE(0xffe1, 0);
  b.writeUInt16BE(2 + 32, 2);
  b.write('Exif\0\0', 4, 'latin1');
  b.write('MM', 10, 'latin1');
  b.writeUInt16BE(42, 12);
  b.writeUInt32BE(8, 14);       // IFD0 at offset 8
  b.writeUInt16BE(1, 18);       // one entry
  b.writeUInt16BE(0x0112, 20);  // Orientation
  b.writeUInt16BE(3, 22);       // SHORT
  b.writeUInt32BE(1, 24);       // count 1
  b.writeUInt16BE(v, 28);       // value, left-justified
  b.writeUInt32BE(0, 32);       // no next IFD
  return b;
}

// A JPEG without its metadata: drops APP1 (EXIF, XMP), APP3-APP13 (IPTC and
// makers' blocks) and comments; keeps APP0 (JFIF), APP2 (the ICC colour
// profile), APP14 (Adobe colour transform) and the image. The orientation
// comes back as a two-byte tag on its own.
function stripJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('This .jpg is not a JPEG file.');
  const out = [buf.subarray(0, 2)];
  let orientation = null;
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw new Error('This JPEG is damaged.');
    const marker = buf[i + 1];
    if (marker === 0xff) { i += 1; continue; }        // fill byte
    if (marker === 0xda) {                            // start of scan: the image itself, to the end
      if (orientation && orientation !== 1) out.splice(1, 0, orientationSegment(orientation));
      out.push(buf.subarray(i));
      return Buffer.concat(out);
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { out.push(buf.subarray(i, i + 2)); i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    const seg = buf.subarray(i, i + 2 + len);
    const isApp = marker >= 0xe0 && marker <= 0xef;
    if (marker === 0xe1 && orientation === null) orientation = exifOrientation(seg.subarray(4));
    const keep = !(marker === 0xfe || (isApp && ![0xe0, 0xe2, 0xee].includes(marker)));
    if (keep) out.push(seg);
    i += 2 + len;
  }
  throw new Error('This JPEG has no image data.');
}

// A PNG without its text, EXIF and time chunks.
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);
function stripPng(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('This .png is not a PNG file.');
  const out = [PNG_SIG];
  let i = 8;
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    const end = i + 12 + len;
    if (end > buf.length) throw new Error('This PNG is damaged.');
    if (!PNG_DROP.has(type)) out.push(buf.subarray(i, end));
    i = end;
    if (type === 'IEND') return Buffer.concat(out);
  }
  throw new Error('This PNG has no end.');
}

function stripPhoto(buf, ext) {
  return ext === '.png' ? stripPng(buf) : stripJpeg(buf);
}

function main() {
const src = process.argv[2];
if (!src) fail('Drop a photo onto "Publish clue photo.bat", or double-click it and pick one.');
if (!fs.existsSync(src)) fail(`There is no file at ${src}`);
const ext = path.extname(src).toLowerCase();
if (!['.jpg', '.jpeg', '.png'].includes(ext)) fail('The photo must be a .jpg or .png. An iPhone saves HEIC: set Settings > Camera > Formats to Most Compatible, or send the photo to this PC as a JPEG.');
const mb = fs.statSync(src).size / 1048576;
if (mb > BIG_MB) console.log(`  The photo is ${mb.toFixed(1)} MB. It will work, but it is slow on mobile data; a phone's "medium" size is plenty.`);

// Up to date first, so a push from another machine is never fought.
try { git('pull', '--rebase', '--quiet'); } catch (e) { fail('Could not update from GitHub. Is this PC online?\n  ' + (e.stderr || e.message)); }

const name = ext === '.png' ? 'photo.png' : 'photo.jpg';
for (const old of ['photo.jpg', 'photo.png']) if (old !== name && fs.existsSync(path.join(HERE, old))) fs.unlinkSync(path.join(HERE, old));
let clean;
try { clean = stripPhoto(fs.readFileSync(src), ext); } catch (e) { fail(e.message + ' Save it again from the phone or a photo app and retry.'); }
fs.writeFileSync(path.join(HERE, name), clean);

const stamp = Date.now();
const indexPath = path.join(HERE, 'index.html');
const html = fs.readFileSync(indexPath, 'utf8');
const next = html.replace(/(<!-- PHOTO --><img id="photo" src=")[^"]*(")/, `$1${name}?v=${stamp}$2`);
if (next === html) fail('index.html has lost its <!-- PHOTO --> marker, so the page cannot be pointed at the photo.');
fs.writeFileSync(indexPath, next);

try {
  // The page and the photo by name (a deleted photo.png or photo.jpg is staged
  // as a deletion), never the whole folder. See COMMITTED above.
  const tracked = git('ls-files').split('\n');
  git('add', '-A', '--', ...COMMITTED.filter((f) => fs.existsSync(path.join(HERE, f)) || tracked.includes(f)));
  const staged = git('diff', '--cached', '--name-only').split('\n').filter(Boolean);
  const extra = staged.filter((f) => !COMMITTED.includes(f));
  if (extra.length) {
    git('reset', '-q', '--', ...extra);
    fail('Refused: these would have been published too: ' + extra.join(', ') + '. Nothing was sent.');
  }
  // This repo is public, so its history must never carry a personal email,
  // whatever this PC's git identity is. Every commit goes out as GG4G Labs on
  // its GitHub no-reply address.
  git('-c', `user.name=${AUTHOR_NAME}`, '-c', `user.email=${AUTHOR_EMAIL}`,
    'commit', '-q', '-m', `Clue photo ${new Date(stamp).toISOString().slice(0, 16).replace('T', ' ')}`);
  git('push', '--quiet');
} catch (e) {
  fail('Could not send the photo to GitHub.\n  ' + (e.stderr || e.message));
}
console.log('  Sent. Waiting for the page to update (usually under a minute)...');

(async () => {
  const want = `${SITE}${name}?v=${stamp}`;
  const until = Date.now() + 4 * 60000;
  while (Date.now() < until) {
    try {
      const page = await (await fetch(`${SITE}?check=${Date.now()}`, { cache: 'no-store' })).text();
      if (page.includes(`v=${stamp}`) && (await fetch(want, { method: 'HEAD' })).ok) {
        console.log(`\n  Live: ${SITE}\n  Scan the label's QR code on a phone to check.\n`);
        return;
      }
    } catch (e) { /* not yet, or offline for a moment */ }
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.log(`\n  Sent, but the page had not updated after 4 minutes. Open ${SITE} in a moment and check the photo.\n`);
})();
}

if (require.main === module) main();

module.exports = { stripJpeg, stripPng, stripPhoto, exifOrientation, COMMITTED };
