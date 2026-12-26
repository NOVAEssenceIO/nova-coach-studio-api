/* ==========================================================================
   NOVA Coach Studio API  ·  Shopify App Proxy server  (v2 — robust)
   Endpoints (storefront calls the /apps/coach/* proxy):
     POST /proxy/coach/save         → update the "coach" metaobject
     POST /proxy/coach/member-save  → create/update "member_profile"
     POST /proxy/coach/post         → create a "village_post" (community board)
     GET  /proxy/coach/posts        → list recent village_post entries (JSON)
     POST /proxy/coach/comment         → create a "village_comment" on a post
     POST /proxy/coach/comment-delete  → delete your OWN comment
     POST /proxy/coach/intake       → prospective member interest form (no login)
     POST /proxy/coach/library-add     → add a "library_item"  (COACHES ONLY)
     GET  /proxy/coach/library         → list library items (all members)
     POST /proxy/coach/library-delete  → delete your OWN library item (coaches)
     GET  /proxy/coach/courses            → courses + this member's lesson state
     POST /proxy/coach/lesson-complete    → mark a lesson done (or undo)
     GET  /proxy/coach/lesson-comments    → discussion for a lesson
     POST /proxy/coach/lesson-comment     → post to a lesson discussion
     POST /proxy/coach/lesson-comment-delete → delete your OWN lesson comment
     GET  /proxy/coach/course-report      → member progress table (COACHES ONLY)
     GET  /proxy/coach/my-courses         → a coach's own courses + lessons
     POST /proxy/coach/course-save        → create/update own course (COACHES)
     POST /proxy/coach/course-delete      → delete own course + its lessons
     POST /proxy/coach/lesson-save        → create/update a lesson in own course
     POST /proxy/coach/lesson-delete      → delete a lesson in own course
     POST /proxy/coach/book-click         → member tapped a coach's Book button →
                                            add/refresh her in that coach's My Clients
   v2 changes:
     • Finds records by fetching + filtering in code (no fragile search query
       on a GID, which was silently matching nothing).
     • Returns the REAL error message so the storefront can show it.
     • Adds the community board (village_post).
   ========================================================================== */

const express = require('express');
const crypto  = require('crypto');

const app = express();
app.use(express.json({ limit: '15mb' }));  // base64 image uploads

// ---- Config ---------------------------------------------------------------
const SHOP          = process.env.SHOP || 'nova-essenceio.myshopify.com';
const CLIENT_ID     = process.env.CLIENT_ID;
const CLIENT_SECRET = process.env.CLIENT_SECRET;
const API_VERSION   = '2026-07';
const API_URL   = `https://${SHOP}/admin/api/${API_VERSION}/graphql.json`;
const TOKEN_URL = `https://${SHOP}/admin/oauth/access_token`;

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.warn('[warn] CLIENT_ID and/or CLIENT_SECRET not set — requests will fail until they are.');
}

// ---- Access token (client-credentials grant) ------------------------------
// NOTE: caching disabled while debugging scope propagation — always fetch fresh.
let _lastTokenScopes = null;
async function getToken() {
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'client_credentials' })
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('token exchange failed: ' + JSON.stringify(j));
  _lastTokenScopes = j.scope || null;
  return j.access_token;
}

// ---- Signed App-Proxy verification ----------------------------------------
function verifyProxy(query) {
  const { signature, ...rest } = query;
  if (!signature) return false;
  const message = Object.keys(rest).sort()
    .map(k => `${k}=${Array.isArray(rest[k]) ? rest[k].join(',') : rest[k]}`)
    .join('');
  const digest = crypto.createHmac('sha256', CLIENT_SECRET).update(message).digest('hex');
  try { return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(signature)); }
  catch (_) { return false; }
}

// ---- Admin GraphQL helper -------------------------------------------------
async function admin(query, variables) {
  const token = await getToken();
  const r = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables })
  });
  return r.json();
}

// ---- Fetch ALL metaobjects of a type, return [{id, fields:{key:value}}] ---
// Reliable: no search query on GIDs. Fine for village-scale volumes.
async function listMetaobjects(type) {
  const out = [];
  let cursor = null;
  do {
    const j = await admin(
      `query($type:String!, $after:String){
         metaobjects(type:$type, first:100, after:$after){
           edges{ node{ id fields{ key value } } }
           pageInfo{ hasNextPage endCursor }
         } }`,
      { type, after: cursor }
    );
    const conn = j.data?.metaobjects;
    if (!conn) break;
    conn.edges.forEach(e => {
      const f = {};
      e.node.fields.forEach(x => { f[x.key] = x.value; });
      out.push({ id: e.node.id, fields: f });
    });
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return out;
}

async function findByCustomer(type, gid) {
  const all = await listMetaobjects(type);
  const numericId = String(gid).split('/').pop();
  return all.find(m => m.fields.customer === gid || m.fields.customer_id === numericId) || null;
}

async function getCustomerName(gid) {
  const j = await admin(
    `query($id:ID!){ customer(id:$id){ firstName lastName displayName } }`,
    { id: gid }
  );
  const c = j.data?.customer;
  if (!c) return 'Villager';
  return (c.displayName || [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Villager').trim();
}

async function updateMetaobject(id, fields) {
  const j = await admin(
    `mutation($id:ID!, $fields:[MetaobjectFieldInput!]!){
       metaobjectUpdate(id:$id, metaobject:{fields:$fields}){ userErrors{field message} } }`,
    { id, fields }
  );
  return j.data?.metaobjectUpdate?.userErrors || [{ message: 'unexpected: ' + JSON.stringify(j) }].filter(() => !j.data);
}

async function createMetaobject(type, fields) {
  const j = await admin(
    `mutation($type:String!, $fields:[MetaobjectFieldInput!]!){
       metaobjectCreate(metaobject:{type:$type, fields:$fields, capabilities:{publishable:{status:ACTIVE}}}){
         userErrors{field message} } }`,
    { type, fields }
  );
  return j.data?.metaobjectCreate?.userErrors || [{ message: 'unexpected: ' + JSON.stringify(j) }].filter(() => !j.data);
}

// ---- Guard ----------------------------------------------------------------
function guard(req, res) {
  if (!verifyProxy(req.query)) { res.status(401).json({ error: 'bad signature' }); return null; }
  const customerId = req.query.logged_in_customer_id;
  if (!customerId) { res.status(401).json({ error: 'not logged in' }); return null; }
  return `gid://shopify/Customer/${customerId}`;
}

// ==========================================================================
//  COACH SAVE
// ==========================================================================
app.post('/proxy/coach/save', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const node = await findByCustomer('coach', gid);
    if (!node) return res.status(403).json({ error: 'no coach record linked to your account. In Shopify admin → Custom data → coach, set the entry\'s customer_id field to ' + String(gid).split('/').pop() });

    const allowed = ['name', 'title', 'photo_url', 'bio', 'booking_url'];
    const fields = allowed.filter(k => k in req.body)
      .map(k => ({ key: k, value: String(req.body[k] ?? '').slice(0, 4000) }));
    ['pillars', 'resource_titles', 'resource_urls', 'link_labels', 'link_urls']
      .forEach(k => { if (Array.isArray(req.body[k])) fields.push({ key: k, value: JSON.stringify(req.body[k]) }); });

    const errs = await updateMetaobject(node.id, fields);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  MEMBER SAVE  (create on first save)
// ==========================================================================
app.post('/proxy/coach/member-save', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const existing = await findByCustomer('member_profile', gid);
    const allowed = ['display_name', 'pronouns', 'tagline', 'bio', 'photo_url', 'location', 'visible'];
    const fields = allowed.filter(k => k in req.body)
      .map(k => ({ key: k, value: String(req.body[k] ?? '').slice(0, 4000) }));
    if (Array.isArray(req.body.pillars)) fields.push({ key: 'pillars', value: JSON.stringify(req.body.pillars) });

    let errs;
    if (existing) {
      errs = await updateMetaobject(existing.id, fields);
    } else {
      fields.push({ key: 'customer', value: gid });
      fields.push({ key: 'customer_id', value: String(gid).split('/').pop() });
      errs = await createMetaobject('member_profile', fields);
    }
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  COMMUNITY BOARD  —  create a post
// ==========================================================================
app.post('/proxy/coach/post', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const body = String(req.body.body ?? '').trim().slice(0, 2000);
    let image = String(req.body.image_url ?? '').trim();
    if (image && !/^https:\/\/cdn\.shopify\.com\//.test(image)) image = '';   // only our own uploads
    if (!body && !image) return res.status(400).json({ error: 'empty post' });
    const authorName = await getCustomerName(gid);
    const fields = [
      { key: 'author',      value: gid },
      { key: 'author_name', value: authorName },
      { key: 'body',        value: body || ' ' },
      { key: 'created_at',  value: new Date().toISOString() }
    ];
    if (image) fields.push({ key: 'image_url', value: image });
    const errs = await createMetaobject('village_post', fields);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    notifyMentions(body, gid, authorName, 'circle');
    res.json({ ok: true, author_name: authorName });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  COMMUNITY BOARD  —  list recent posts (newest first)
// ==========================================================================
app.get('/proxy/coach/posts', async (req, res) => {
  // read-only; still require the signed proxy so it can't be hammered directly
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const me = req.query.logged_in_customer_id ? `gid://shopify/Customer/${req.query.logged_in_customer_id}` : null;
  try {
    const all = await listMetaobjects('village_post');
    all.sort((a, b) => String(b.fields.created_at || '').localeCompare(String(a.fields.created_at || '')));
    // group comments by their parent post, oldest first
    const comments = await listMetaobjects('village_comment');
    comments.sort((a, b) => String(a.fields.created_at || '').localeCompare(String(b.fields.created_at || '')));
    const byPost = {};
    comments.forEach(c => {
      const key = c.fields.post;
      if (!key) return;
      (byPost[key] = byPost[key] || []).push(c);
    });
    res.json({ ok: true, posts: all.slice(0, 50).map(p => ({
      id: p.id,
      author_name: p.fields.author_name || 'Villager',
      body: (p.fields.body || '').trim(),
      image_url: p.fields.image_url || '',
      created_at: p.fields.created_at || '',
      mine: !!me && p.fields.author === me,
      comments: (byPost[p.id] || []).map(c => ({
        id: c.id,
        author_name: c.fields.author_name || 'Villager',
        body: c.fields.body || '',
        created_at: c.fields.created_at || '',
        mine: !!me && c.fields.author === me
      }))
    })) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  COMMUNITY BOARD  —  add a comment to a post
// ==========================================================================
app.post('/proxy/coach/comment', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const postId = String(req.body.post || '');
    if (!postId.startsWith('gid://shopify/Metaobject/')) return res.status(400).json({ error: 'bad post id' });
    const body = String(req.body.body ?? '').trim().slice(0, 1000);
    if (!body) return res.status(400).json({ error: 'empty comment' });
    const authorName = await getCustomerName(gid);
    const errs = await createMetaobject('village_comment', [
      { key: 'post',        value: postId },
      { key: 'author',      value: gid },
      { key: 'author_name', value: authorName },
      { key: 'body',        value: body },
      { key: 'created_at',  value: new Date().toISOString() }
    ]);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    notifyMentions(body, gid, authorName, 'comment');
    res.json({ ok: true, author_name: authorName });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  COMMUNITY BOARD  —  delete your OWN comment
// ==========================================================================
app.post('/proxy/coach/comment-delete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const id = String(req.body.id || '');
    if (!id.startsWith('gid://shopify/Metaobject/')) return res.status(400).json({ error: 'bad id' });
    const all = await listMetaobjects('village_comment');
    const c = all.find(x => x.id === id);
    if (!c) return res.status(404).json({ error: 'comment not found' });
    if (c.fields.author !== gid) return res.status(403).json({ error: 'not your comment' });
    const j = await admin(
      `mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{message} } }`,
      { id }
    );
    const errs = j.data?.metaobjectDelete?.userErrors;
    if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  COMMUNITY BOARD  —  delete your OWN post
// ==========================================================================
app.post('/proxy/coach/post-delete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const id = String(req.body.id || '');
    if (!id.startsWith('gid://shopify/Metaobject/')) return res.status(400).json({ error: 'bad id' });
    // confirm ownership before deleting
    const posts = await listMetaobjects('village_post');
    const post = posts.find(p => p.id === id);
    if (!post) return res.status(404).json({ error: 'post not found' });
    if (post.fields.author !== gid) return res.status(403).json({ error: 'not your post' });
    const j = await admin(
      `mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{message} } }`,
      { id }
    );
    const errs = j.data?.metaobjectDelete?.userErrors;
    if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  FILE UPLOAD  →  POST /proxy/coach/upload
//  Body: { filename, mimeType, dataBase64, kind }
//  kind "image" (default) → profile photos, anyone signed in.
//  kind "file"            → PDFs / audio / docs for the Library, COACHES ONLY.
//  Returns { ok, url } — a permanent cdn.shopify.com URL.
//  Requires app scopes: write_files, read_files.
// ==========================================================================
app.post('/proxy/coach/upload', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const { filename, mimeType, dataBase64 } = req.body || {};
    const kind = req.body?.kind === 'file' ? 'file' : 'image';
    if (!dataBase64 || !mimeType) return res.status(400).json({ error: 'missing file data' });

    if (kind === 'image') {
      if (!/^image\//.test(mimeType)) return res.status(400).json({ error: 'images only' });
    } else {
      const coach = await findByCustomer('coach', gid);
      if (!coach) return res.status(403).json({ error: 'coaches only' });
    }

    const buf = Buffer.from(dataBase64, 'base64');
    const cap = kind === 'file' ? 20 : 12;
    if (buf.length > cap * 1024 * 1024) return res.status(400).json({ error: 'file too large (max ' + cap + 'MB)' });
    const name = (filename || (kind === 'file' ? 'upload.pdf' : 'upload.jpg')).replace(/[^\w.\-]/g, '_');
    const resource = kind === 'file' ? 'FILE' : 'IMAGE';

    // 1) staged target
    const staged = await admin(
      `mutation($input:[StagedUploadInput!]!){
         stagedUploadsCreate(input:$input){
           stagedTargets{ url resourceUrl parameters{ name value } }
           userErrors{ message } } }`,
      { input: [{ filename: name, mimeType, resource, httpMethod: 'POST' }] }
    );
    const t = staged.data?.stagedUploadsCreate?.stagedTargets?.[0];
    if (!t) return res.status(400).json({ error: 'staged upload failed: ' + JSON.stringify(staged.data?.stagedUploadsCreate?.userErrors || staged) });

    // 2) POST the bytes to the staged target
    const form = new FormData();
    t.parameters.forEach(p => form.append(p.name, p.value));
    form.append('file', new Blob([buf], { type: mimeType }), name);
    const up = await fetch(t.url, { method: 'POST', body: form });
    if (!up.ok) return res.status(400).json({ error: 'upload POST failed (' + up.status + ')' });

    // 3) register the file in Shopify
    const created = await admin(
      `mutation($files:[FileCreateInput!]!){
         fileCreate(files:$files){
           files{ id fileStatus
             ... on MediaImage { image { url } }
             ... on GenericFile { url } }
           userErrors{ message } } }`,
      { files: [{ originalSource: t.resourceUrl, contentType: resource }] }
    );
    const fileNode = created.data?.fileCreate?.files?.[0];
    const cErr = created.data?.fileCreate?.userErrors;
    if (cErr?.length) return res.status(400).json({ error: cErr.map(e => e.message).join('; ') });
    if (!fileNode) return res.status(400).json({ error: 'fileCreate failed' });

    // 4) poll until the CDN URL is ready (processing is async)
    let url = fileNode.image?.url || fileNode.url || null;
    for (let i = 0; i < 10 && !url; i++) {
      await new Promise(r => setTimeout(r, 700));
      const q = await admin(
        `query($id:ID!){ node(id:$id){
           ... on MediaImage { fileStatus image { url } }
           ... on GenericFile { fileStatus url } } }`,
        { id: fileNode.id }
      );
      url = q.data?.node?.image?.url || q.data?.node?.url || null;
    }
    if (!url) return res.status(202).json({ error: 'file still processing — try again in a moment' });
    res.json({ ok: true, url });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  LIBRARY  —  coaches add / delete items;  members just read them
//  Metaobject "library_item": title, description, pillar, format, file_url,
//  author_name, author, created_at
// ==========================================================================
app.post('/proxy/coach/library-add', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const coach = await findByCustomer('coach', gid);
    if (!coach) return res.status(403).json({ error: 'coaches only' });

    const title = String(req.body.title ?? '').trim().slice(0, 200);
    const fileUrl = String(req.body.file_url ?? '').trim().slice(0, 1000);
    if (!title) return res.status(400).json({ error: 'title required' });
    if (!fileUrl) return res.status(400).json({ error: 'upload a file first' });

    const authorName = await getCustomerName(gid);
    const errs = await createMetaobject('library_item', [
      { key: 'title',       value: title },
      { key: 'description', value: String(req.body.description ?? '').trim().slice(0, 2000) },
      { key: 'pillar',      value: String(req.body.pillar ?? '').trim().slice(0, 60) },
      { key: 'format',      value: String(req.body.format ?? '').trim().slice(0, 20) },
      { key: 'file_url',    value: fileUrl },
      { key: 'author',      value: gid },
      { key: 'author_name', value: authorName },
      { key: 'created_at',  value: new Date().toISOString() }
    ]);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.get('/proxy/coach/library', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const me = req.query.logged_in_customer_id ? `gid://shopify/Customer/${req.query.logged_in_customer_id}` : null;
  try {
    const all = await listMetaobjects('library_item');
    all.sort((a, b) => String(b.fields.created_at || '').localeCompare(String(a.fields.created_at || '')));
    res.json({ ok: true, items: all.map(i => ({
      id: i.id,
      title: i.fields.title || 'Untitled',
      description: i.fields.description || '',
      pillar: i.fields.pillar || '',
      format: i.fields.format || '',
      file_url: i.fields.file_url || '',
      author_name: i.fields.author_name || '',
      created_at: i.fields.created_at || '',
      mine: !!me && i.fields.author === me
    })) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/library-delete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const id = String(req.body.id || '');
    if (!id.startsWith('gid://shopify/Metaobject/')) return res.status(400).json({ error: 'bad id' });
    const all = await listMetaobjects('library_item');
    const item = all.find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'item not found' });
    if (item.fields.author !== gid) return res.status(403).json({ error: 'not your item' });
    const j = await admin(
      `mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{message} } }`,
      { id }
    );
    const errs = j.data?.metaobjectDelete?.userErrors;
    if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  COURSES  —  Skool-style sequential lessons with progress + gating
//  Metaobjects: course, course_lesson, course_progress, lesson_comment
// ==========================================================================

// Which courses can this customer open?
//   course.access      = comma list of tier names that include it, e.g.
//                        "Empowered,Nourished"  (blank = not tier-included)
//   course.required_tag = customer tag granted on purchase, e.g. "course_pop"
function courseUnlocked(course, tagsLower, tierLower) {
  const access = String(course.fields.access || '').toLowerCase();
  if (access) {
    const tiers = access.split(',').map(s => s.trim()).filter(Boolean);
    if (tiers.some(t => tierLower && tierLower.includes(t))) return true;
    if (tiers.some(t => tagsLower.includes(t))) return true;
  }
  const need = String(course.fields.required_tag || '').toLowerCase().trim();
  if (need && tagsLower.includes(need)) return true;
  return false;
}

// name of the coach who owns a course (course.coach holds the coach gid)
function coachNameFor(course, coachById) {
  const c = coachById[course.fields.coach];
  return c ? (c.fields.name || '') : '';
}

async function getCustomerTags(gid) {
  const j = await admin(`query($id:ID!){ customer(id:$id){ tags } }`, { id: gid });
  return (j.data?.customer?.tags || []).map(t => String(t).toLowerCase());
}

function num(v, d) { const n = parseInt(v, 10); return isNaN(n) ? d : n; }

// ---- GET /proxy/coach/courses  → every course + this member's lesson state
app.get('/proxy/coach/courses', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const cid = req.query.logged_in_customer_id;
  if (!cid) return res.status(401).json({ error: 'not logged in' });
  const gid = `gid://shopify/Customer/${cid}`;
  try {
    const [courses, lessons, progress, tags, coaches] = await Promise.all([
      listMetaobjects('course'),
      listMetaobjects('course_lesson'),
      listMetaobjects('course_progress'),
      getCustomerTags(gid),
      listMetaobjects('coach')
    ]);
    const coachById = {};
    coaches.forEach(c => { coachById[c.id] = c; });
    const tierLower = tags.join(',');
    const minePr = progress.filter(p => p.fields.member === gid);
    const doneSet = new Set(minePr.filter(p => p.fields.lesson !== 'enrolled').map(p => p.fields.lesson));
    // enrollment stamps live in course_progress with lesson === 'enrolled'
    const enrolledAt = {};
    minePr.filter(p => p.fields.lesson === 'enrolled')
          .forEach(p => { enrolledAt[p.fields.course] = p.fields.completed_at; });
    const DAY = 86400000;
    const now = Date.now();

    // pass 1 — which courses has this member finished? (the curriculum
    // pathway lets a course require another course first)
    const lessonsByCourse = {};
    lessons.forEach(l => {
      const k = l.fields.course;
      if (!k) return;
      (lessonsByCourse[k] = lessonsByCourse[k] || []).push(l);
    });
    const courseComplete = {};
    Object.keys(lessonsByCourse).forEach(k => {
      const ls = lessonsByCourse[k];
      courseComplete[k] = ls.length > 0 && ls.every(l => doneSet.has(l.id));
    });

    const out = courses
      .filter(c => String(c.fields.status || '').toLowerCase() === 'published')
      .sort((a, b) => num(a.fields.journey_position, num(a.fields.position, 99))
                    - num(b.fields.journey_position, num(b.fields.position, 99)))
      .map(c => {
        const prereq = String(c.fields.prerequisite || '').trim();
        const prereqMet = !prereq || !!courseComplete[prereq];
        const entitled = courseUnlocked(c, tags, tierLower);
        const unlocked = entitled && prereqMet;
        const drip = num(c.fields.drip_days, 0);   // 0 = no date gate
        const start = enrolledAt[c.id] ? Date.parse(enrolledAt[c.id]) : (unlocked ? now : null);
        const mine = (lessonsByCourse[c.id] || [])
          .slice()
          .sort((a, b) => num(a.fields.position, 99) - num(b.fields.position, 99));
        let priorDone = true;
        const ls = mine.map((l, idx) => {
          const complete = doneSet.has(l.id);
          // date gate: lesson N opens drip*(N-1) days after enrollment
          let dateOpen = true, availableOn = '';
          if (drip > 0 && start) {
            const opensAt = start + (idx * drip * DAY);
            dateOpen = now >= opensAt;
            if (!dateOpen) availableOn = new Date(opensAt).toISOString();
          }
          const open = unlocked && priorDone && dateOpen;
          const row = {
            id: l.id,
            position: idx + 1,
            title: l.fields.title || 'Lesson ' + (idx + 1),
            summary: l.fields.summary || '',
            minutes: l.fields.minutes || '',
            complete,
            locked: !open,
            locked_by_date: unlocked && priorDone && !dateOpen,
            available_on: availableOn,
            // content only travels when the lesson is actually open
            body:      open ? (l.fields.body || '') : '',
            video_url: open ? (l.fields.video_url || '') : '',
            file_url:  open ? (l.fields.file_url || '') : ''
          };
          if (!complete) priorDone = false;
          return row;
        });
        const doneCount = ls.filter(l => l.complete).length;
        const next = ls.find(l => !l.complete && !l.locked) || null;
        return {
          id: c.id,
          title: c.fields.title || 'Course',
          description: c.fields.description || '',
          cover_url: c.fields.cover_url || '',
          pillar: c.fields.pillar || '',
          product_url: c.fields.product_url || '',
          drip_days: drip,
          coach_name: coachNameFor(c, coachById),
          journey_position: num(c.fields.journey_position, num(c.fields.position, 0)),
          entitled,
          prereq_met: prereqMet,
          prereq_title: (prereq && !prereqMet)
            ? ((courses.find(x => x.id === prereq) || { fields: {} }).fields.title || 'the previous course')
            : '',
          unlocked,
          lessons: ls,
          total: ls.length,
          done: doneCount,
          percent: ls.length ? Math.round(doneCount * 100 / ls.length) : 0,
          completed: ls.length > 0 && doneCount === ls.length,
          next_lesson: next ? { id: next.id, title: next.title, position: next.position } : null
        };
      });

    // stamp enrollment the first time a member opens a drip course they can access
    const needStamp = courses.filter(c =>
      courseUnlocked(c, tags, tierLower) && num(c.fields.drip_days, 0) > 0 && !enrolledAt[c.id]
    );
    for (const c of needStamp) {
      await createMetaobject('course_progress', [
        { key: 'member',       value: gid },
        { key: 'lesson',       value: 'enrolled' },
        { key: 'course',       value: c.id },
        { key: 'completed_at', value: new Date().toISOString() }
      ]);
    }

    res.json({ ok: true, courses: out });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ---- POST /proxy/coach/lesson-complete  { lesson, course, undo? }
app.post('/proxy/coach/lesson-complete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const lesson = String(req.body.lesson || '');
    const course = String(req.body.course || '');
    if (!lesson.startsWith('gid://shopify/Metaobject/')) return res.status(400).json({ error: 'bad lesson id' });

    const all = await listMetaobjects('course_progress');
    const existing = all.find(p => p.fields.member === gid && p.fields.lesson === lesson);

    if (req.body.undo) {
      if (!existing) return res.json({ ok: true });
      const j = await admin(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{message} } }`, { id: existing.id });
      const errs = j.data?.metaobjectDelete?.userErrors;
      if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
      return res.json({ ok: true });
    }

    if (existing) return res.json({ ok: true });  // already complete
    const errs = await createMetaobject('course_progress', [
      { key: 'member',       value: gid },
      { key: 'lesson',       value: lesson },
      { key: 'course',       value: course },
      { key: 'completed_at', value: new Date().toISOString() }
    ]);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ---- Lesson discussion -----------------------------------------------------
app.get('/proxy/coach/lesson-comments', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const cid = req.query.logged_in_customer_id;
  const me = cid ? `gid://shopify/Customer/${cid}` : null;
  const lesson = String(req.query.lesson || '');
  try {
    const all = await listMetaobjects('lesson_comment');
    const rows = all
      .filter(c => !lesson || c.fields.lesson === lesson)
      .sort((a, b) => String(a.fields.created_at || '').localeCompare(String(b.fields.created_at || '')))
      .map(c => ({
        id: c.id,
        lesson: c.fields.lesson || '',
        author_name: c.fields.author_name || 'Villager',
        body: c.fields.body || '',
        created_at: c.fields.created_at || '',
        mine: !!me && c.fields.author === me
      }));
    res.json({ ok: true, comments: rows });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/lesson-comment', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const lesson = String(req.body.lesson || '');
    if (!lesson.startsWith('gid://shopify/Metaobject/')) return res.status(400).json({ error: 'bad lesson id' });
    const body = String(req.body.body ?? '').trim().slice(0, 1000);
    if (!body) return res.status(400).json({ error: 'empty comment' });
    const authorName = await getCustomerName(gid);
    const errs = await createMetaobject('lesson_comment', [
      { key: 'lesson',      value: lesson },
      { key: 'author',      value: gid },
      { key: 'author_name', value: authorName },
      { key: 'body',        value: body },
      { key: 'created_at',  value: new Date().toISOString() }
    ]);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    notifyMentions(body, gid, authorName, 'lesson');
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/lesson-comment-delete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const id = String(req.body.id || '');
    if (!id.startsWith('gid://shopify/Metaobject/')) return res.status(400).json({ error: 'bad id' });
    const all = await listMetaobjects('lesson_comment');
    const c = all.find(x => x.id === id);
    if (!c) return res.status(404).json({ error: 'comment not found' });
    if (c.fields.author !== gid) return res.status(403).json({ error: 'not your comment' });
    const j = await admin(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{message} } }`, { id });
    const errs = j.data?.metaobjectDelete?.userErrors;
    if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ---- COACH VIEW: how far along is everyone? (coaches only) -----------------
app.get('/proxy/coach/course-report', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const cid = req.query.logged_in_customer_id;
  if (!cid) return res.status(401).json({ error: 'not logged in' });
  const gid = `gid://shopify/Customer/${cid}`;
  try {
    const coach = await findByCustomer('coach', gid);
    if (!coach) return res.status(403).json({ error: 'coaches only' });

    const [courses, lessons, progress, profiles] = await Promise.all([
      listMetaobjects('course'),
      listMetaobjects('course_lesson'),
      listMetaobjects('course_progress'),
      listMetaobjects('member_profile')
    ]);
    const nameOf = {};
    profiles.forEach(p => { if (p.fields.customer) nameOf[p.fields.customer] = p.fields.display_name || ''; });
    const totals = {};
    courses.forEach(c => { totals[c.id] = lessons.filter(l => l.fields.course === c.id).length; });
    const titleOf = {};
    courses.forEach(c => { titleOf[c.id] = c.fields.title || 'Course'; });

    const byMember = {};
    progress.filter(p => p.fields.lesson !== 'enrolled').forEach(p => {
      const m = p.fields.member, c = p.fields.course;
      if (!m) return;
      byMember[m] = byMember[m] || {};
      byMember[m][c] = (byMember[m][c] || 0) + 1;
    });

    const rows = [];
    Object.keys(byMember).forEach(m => {
      Object.keys(byMember[m]).forEach(c => {
        const total = totals[c] || 0;
        rows.push({
          member: nameOf[m] || 'Villager',
          course: titleOf[c] || 'Course',
          done: byMember[m][c],
          total,
          percent: total ? Math.round(byMember[m][c] * 100 / total) : 0
        });
      });
    });
    rows.sort((a, b) => b.percent - a.percent);
    res.json({ ok: true, rows });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  COURSE BUILDER  —  coaches create and edit their OWN courses
//  A coach may only touch a course whose "coach" field is their coach record.
// ==========================================================================

async function requireCoach(gid, res) {
  const coach = await findByCustomer('coach', gid);
  if (!coach) { res.status(403).json({ error: 'coaches only' }); return null; }
  return coach;
}

// ---- GET /proxy/coach/my-courses → this coach's courses WITH full lessons
app.get('/proxy/coach/my-courses', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const cid = req.query.logged_in_customer_id;
  if (!cid) return res.status(401).json({ error: 'not logged in' });
  const gid = `gid://shopify/Customer/${cid}`;
  try {
    const coach = await requireCoach(gid, res); if (!coach) return;
    const [courses, lessons] = await Promise.all([
      listMetaobjects('course'), listMetaobjects('course_lesson')
    ]);
    const mine = courses
      .filter(c => c.fields.coach === coach.id)
      .sort((a, b) => num(a.fields.journey_position, 99) - num(b.fields.journey_position, 99));
    res.json({ ok: true,
      all_courses: courses.map(c => ({ id: c.id, title: c.fields.title || 'Course' })),
      courses: mine.map(c => ({
        id: c.id,
        title: c.fields.title || '',
        description: c.fields.description || '',
        pillar: c.fields.pillar || '',
        access: c.fields.access || '',
        required_tag: c.fields.required_tag || '',
        product_url: c.fields.product_url || '',
        drip_days: c.fields.drip_days || '',
        status: c.fields.status || 'draft',
        prerequisite: c.fields.prerequisite || '',
        journey_position: c.fields.journey_position || '',
        lessons: lessons.filter(l => l.fields.course === c.id)
          .sort((a, b) => num(a.fields.position, 99) - num(b.fields.position, 99))
          .map(l => ({
            id: l.id,
            position: l.fields.position || '',
            title: l.fields.title || '',
            summary: l.fields.summary || '',
            minutes: l.fields.minutes || '',
            body: l.fields.body || '',
            video_url: l.fields.video_url || '',
            file_url: l.fields.file_url || ''
          }))
      })) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

const COURSE_KEYS = ['title','description','pillar','access','required_tag',
                     'product_url','drip_days','prerequisite','journey_position','cover_url'];
// 'status' is deliberately NOT in COURSE_KEYS — only the shop owner publishes
// a course (in Shopify admin). Anything a coach saves stays a draft.

// ---- POST /proxy/coach/course-save  { id?, ...fields }
app.post('/proxy/coach/course-save', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const coach = await requireCoach(gid, res); if (!coach) return;
    const title = String(req.body.title ?? '').trim();
    if (!title) return res.status(400).json({ error: 'title required' });

    const fields = COURSE_KEYS.filter(k => k in req.body)
      .map(k => ({ key: k, value: String(req.body[k] ?? '').slice(0, 4000) }));

    const id = String(req.body.id || '');
    if (id) {
      const all = await listMetaobjects('course');
      const c = all.find(x => x.id === id);
      if (!c) return res.status(404).json({ error: 'course not found' });
      if (c.fields.coach !== coach.id) return res.status(403).json({ error: 'not your course' });
      const errs = await updateMetaobject(id, fields);
      if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
      return res.json({ ok: true, id });
    }

    fields.push({ key: 'coach', value: coach.id });
    fields.push({ key: 'status', value: 'draft' });   // owner publishes it
    const j = await admin(
      `mutation($fields:[MetaobjectFieldInput!]!){
         metaobjectCreate(metaobject:{type:"course", fields:$fields, capabilities:{publishable:{status:ACTIVE}}}){
           metaobject{ id } userErrors{ field message } } }`,
      { fields }
    );
    const errs = j.data?.metaobjectCreate?.userErrors;
    if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true, id: j.data?.metaobjectCreate?.metaobject?.id || '' });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ---- POST /proxy/coach/course-delete  { id }   (also removes its lessons)
app.post('/proxy/coach/course-delete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const coach = await requireCoach(gid, res); if (!coach) return;
    const id = String(req.body.id || '');
    const all = await listMetaobjects('course');
    const c = all.find(x => x.id === id);
    if (!c) return res.status(404).json({ error: 'course not found' });
    if (c.fields.coach !== coach.id) return res.status(403).json({ error: 'not your course' });

    const lessons = await listMetaobjects('course_lesson');
    for (const l of lessons.filter(l => l.fields.course === id)) {
      await admin(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId } }`, { id: l.id });
    }
    await admin(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId } }`, { id });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

const LESSON_KEYS = ['position','title','summary','minutes','body','video_url','file_url'];

// ---- POST /proxy/coach/lesson-save  { id?, course, ...fields }
app.post('/proxy/coach/lesson-save', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const coach = await requireCoach(gid, res); if (!coach) return;
    const courseId = String(req.body.course || '');
    const courses = await listMetaobjects('course');
    const c = courses.find(x => x.id === courseId);
    if (!c) return res.status(404).json({ error: 'course not found' });
    if (c.fields.coach !== coach.id) return res.status(403).json({ error: 'not your course' });

    const title = String(req.body.title ?? '').trim();
    if (!title) return res.status(400).json({ error: 'lesson title required' });
    const fields = LESSON_KEYS.filter(k => k in req.body)
      .map(k => ({ key: k, value: String(req.body[k] ?? '').slice(0, 20000) }));

    const id = String(req.body.id || '');
    if (id) {
      const lessons = await listMetaobjects('course_lesson');
      const l = lessons.find(x => x.id === id);
      if (!l) return res.status(404).json({ error: 'lesson not found' });
      if (l.fields.course !== courseId) return res.status(403).json({ error: 'lesson/course mismatch' });
      const errs = await updateMetaobject(id, fields);
      if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
      return res.json({ ok: true, id });
    }

    fields.push({ key: 'course', value: courseId });
    const errs = await createMetaobject('course_lesson', fields);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ---- POST /proxy/coach/lesson-delete  { id }
app.post('/proxy/coach/lesson-delete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const coach = await requireCoach(gid, res); if (!coach) return;
    const id = String(req.body.id || '');
    const [lessons, courses] = await Promise.all([
      listMetaobjects('course_lesson'), listMetaobjects('course')
    ]);
    const l = lessons.find(x => x.id === id);
    if (!l) return res.status(404).json({ error: 'lesson not found' });
    const c = courses.find(x => x.id === l.fields.course);
    if (!c || c.fields.coach !== coach.id) return res.status(403).json({ error: 'not your lesson' });
    const j = await admin(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{message} } }`, { id });
    const errs = j.data?.metaobjectDelete?.userErrors;
    if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  VILLAGE INTAKE  —  prospective founding members (NO login required)
//  POST /proxy/coach/intake  { name, email, phone, city, pillar, wants[],
//                              tier, contact, invited_by, note, website }
//  Saves an "intake" metaobject. Optional email alert via Resend if
//  RESEND_API_KEY + ALERT_EMAIL are set on Render.
// ==========================================================================
const _recentIntakes = new Map();   // email -> timestamp (dedupe double-taps)
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

app.post('/proxy/coach/intake', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  try {
    const b = req.body || {};
    if (b.website) return res.json({ ok: true });            // honeypot: bots fill hidden field
    const name  = clip(b.name, 120);
    const email = clip(b.email, 160).toLowerCase();
    if (!name) return res.status(400).json({ error: 'Please add your name.' });
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Please add a valid email address.' });

    const last = _recentIntakes.get(email);
    if (last && Date.now() - last < 10 * 60 * 1000) return res.json({ ok: true, duplicate: true });
    _recentIntakes.set(email, Date.now());

    const wants = Array.isArray(b.wants) ? b.wants.map(w => clip(w, 60)).slice(0, 12).join(', ') : clip(b.wants, 600);
    const entry = {
      name, email,
      phone:        clip(b.phone, 40),
      city:         clip(b.city, 80),
      pillar:       clip(b.pillar, 40),
      wants,
      tier:         clip(b.tier, 60),
      contact_pref: clip(b.contact, 20) || 'Text',
      invited_by:   clip(b.invited_by, 160),
      note:         clip(b.note, 2000),
      status:       'new',
      created_at:   new Date().toISOString()
    };
    const fields = Object.entries(entry).filter(([, v]) => v !== '').map(([key, value]) => ({ key, value }));
    const errs = await createMetaobject('intake', fields);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });

    if (process.env.RESEND_API_KEY && process.env.ALERT_EMAIL) {
      const lines = [
        `Name: ${entry.name}`, `Email: ${entry.email}`, `Phone: ${entry.phone || '—'}`,
        `Town: ${entry.city || '—'}`, `Reach by: ${entry.contact_pref}`,
        `Leaning toward: ${entry.tier || '—'}`, `Loudest right now: ${entry.pillar || '—'}`,
        `Hoping to find: ${entry.wants || '—'}`, `Invited by: ${entry.invited_by || '—'}`,
        '', entry.note ? 'Note:\n' + entry.note : '',
        '', 'Reply within 48 hours — that was the promise.'
      ];
      fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
        body: JSON.stringify({
          from: process.env.ALERT_FROM || 'NOVA Village <onboarding@resend.dev>',
          to: process.env.ALERT_EMAIL,
          subject: `New founding member interest: ${entry.name}${entry.tier ? ' — ' + entry.tier : ''}`,
          text: lines.join('\n')
        })
      }).catch(e => console.error('[intake alert]', e));
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  BOOKING MATCH — a member taps "Book a session" on a coach card in the
//  Coaches directory → she appears in that coach's My Clients
//  (client_assignment). One row per member + coach; repeat taps just refresh
//  last_booking_click. Needs client_assignment fields: customer_id, source,
//  last_booking_click (single line text).
// ==========================================================================
async function createAssignment(fields, publishable) {
  const mo = publishable
    ? `metaobject:{type:"client_assignment", fields:$fields, capabilities:{publishable:{status:ACTIVE}}}`
    : `metaobject:{type:"client_assignment", fields:$fields}`;
  const j = await admin(`mutation($fields:[MetaobjectFieldInput!]!){ metaobjectCreate(${mo}){ userErrors{field message} } }`, { fields });
  if (!j.data) return [{ message: 'unexpected: ' + JSON.stringify(j.errors || j).slice(0, 300) }];
  return j.data.metaobjectCreate?.userErrors || [];
}

const TIER_BY_TAG = [['nourished_membership', 'Nourished'], ['empowered_membership', 'Empowered'], ['villager_membership', 'Villager'], ['explorer_membership', 'Explorer'], ['explorer', 'Explorer']];

app.post('/proxy/coach/book-click', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    let coachId = String(req.body.coach || '').trim();
    if (!coachId) return res.status(400).json({ error: 'missing coach' });
    if (/^\d+$/.test(coachId)) coachId = 'gid://shopify/Metaobject/' + coachId;   // Liquid may send the bare number
    const cid = String(gid).split('/').pop();
    const coaches = await listMetaobjects('coach');
    const coach = coaches.find(c => c.id === coachId || c.id.split('/').pop() === coachId.split('/').pop());
    if (!coach) return res.status(404).json({ error: 'coach not found: ' + coachId });
    coachId = coach.id;
    if (coach.fields.customer === gid || coach.fields.customer_id === cid) return res.json({ ok: true, self: true });

    const now = new Date().toISOString();
    const rows = await listMetaobjects('client_assignment');
    const existing = rows.find(a => a.fields.coach === coachId && a.fields.customer_id === cid);
    if (existing) {
      await updateMetaobject(existing.id, [{ key: 'last_booking_click', value: now }]);
      return res.json({ ok: true, existing: true });
    }

    const j = await admin(`query($id:ID!){ customer(id:$id){ displayName email tags } }`, { id: gid });
    const c = j.data?.customer || {};
    const tags = (c.tags || []).map(t => String(t).toLowerCase());
    const tier = (TIER_BY_TAG.find(([t]) => tags.includes(t)) || [null, 'Member'])[1];
    const prof = await findByCustomer('member_profile', gid);
    const pf = prof?.fields || {};
    const name = (pf.display_name || c.displayName || 'Villager').trim();
    const day = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

    const core = [
      { key: 'coach',       value: coachId },
      { key: 'customer_id', value: cid },
      { key: 'member_name', value: name },
      { key: 'member_email', value: c.email || '' }
    ];
    const extra = [
      { key: 'member_tier',  value: tier },
      { key: 'member_photo', value: pf.photo_url || '' },
      { key: 'source',       value: 'booking_link' },
      { key: 'status',       value: 'New' },
      { key: 'next_session', value: 'Not scheduled' },
      { key: 'last_booking_click', value: now },
      { key: 'note', value: `Tapped your booking link on ${day}.` }
    ];
    if (pf.pillars) extra.push({ key: 'focus_pillars', value: pf.pillars });

    // Try richest → simplest, with and without the publishable capability,
    // so a mismatch in the client_assignment definition doesn't block the match.
    const full = core.concat(extra).filter(f => f.value !== '');
    const basic = core.filter(f => f.value !== '');
    const tries = [];
    let errs = [];
    for (const [fields, pub] of [[full, true], [full, false], [basic, true], [basic, false]]) {
      errs = await createAssignment(fields, pub);
      tries.push(errs.map(e => (e.field ? e.field.join('.') + ': ' : '') + e.message).join('; ') || 'ok');
      if (!errs.length) break;
    }
    console.log('[book-click]', name, '→', coach.fields.name, tries);
    if (errs.length) return res.status(400).json({ error: tries.join(' | ') });
    res.json({ ok: true, created: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  SESSION CREDITS  —  1 credit = 1 class (any price). Expire monthly.
//  Metaobject `credit_use`: customer_id, cycle (YYYY-MM), product_handle,
//  code, status (pending|used), created_at.
//  Scopes: read_products, read_discounts, write_discounts.
// ==========================================================================
const CREDIT_ALLOWANCE = { Explorer: 0, Villager: 2, Empowered: 6, Nourished: Infinity, Member: 0 };
const MEMBER_DISCOUNT  = { Explorer: 0, Villager: 10, Empowered: 15, Nourished: 30, Member: 0 };
const CODE_HOURS = 48;
// Classes that never use a credit (match against product handle or title)
const NO_CREDIT = [/art[-\s]of[-\s]loving/i, /date[-\s]?night/i];

function tierFromTags(tags) {
  const t = tags.join(',');
  if (t.includes('nourished')) return 'Nourished';
  if (t.includes('empowered')) return 'Empowered';
  if (t.includes('villager') || t.includes('pocket of peace')) return 'Villager';
  if (t.includes('explorer')) return 'Explorer';
  return 'Member';
}
const cycleKey = (d = new Date()) => d.toISOString().slice(0, 7);
function nextReset() {
  const d = new Date(); return new Date(d.getFullYear(), d.getMonth() + 1, 1)
    .toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
}

async function codeUsed(code) {
  const j = await admin(`query($c:String!){ codeDiscountNodeByCode(code:$c){ codeDiscount{ ... on DiscountCodeBasic { asyncUsageCount } } } }`, { c: code });
  return (j.data?.codeDiscountNodeByCode?.codeDiscount?.asyncUsageCount || 0) > 0;
}

// Returns { tier, allowance, used, rows } with pending codes refreshed.
async function creditState(gid) {
  const cid = String(gid).split('/').pop();
  const tier = tierFromTags(await getCustomerTags(gid));
  const cycle = cycleKey();
  const all = await listMetaobjects('credit_use');
  const rows = all.filter(r => r.fields.customer_id === cid && r.fields.cycle === cycle);
  const now = Date.now();
  let used = 0;
  for (const r of rows) {
    if (r.fields.status !== 'used' && r.fields.code && await codeUsed(r.fields.code)) {
      await updateMetaobject(r.id, [{ key: 'status', value: 'used' }]);
      r.fields.status = 'used';
    }
    r.live = r.fields.status === 'pending' && now - Date.parse(r.fields.created_at) < CODE_HOURS * 3600e3;
    if (r.fields.status === 'used' || r.live) used++;
  }
  return { tier, allowance: CREDIT_ALLOWANCE[tier], used, rows, cycle, cid };
}

// ---- GET /proxy/coach/credits → balance for the portal header
app.get('/proxy/coach/credits', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const cid = req.query.logged_in_customer_id;
  if (!cid) return res.status(401).json({ error: 'not logged in' });
  try {
    const s = await creditState(`gid://shopify/Customer/${cid}`);
    const unlimited = s.allowance === Infinity;
    res.json({ tier: s.tier, unlimited, total: unlimited ? null : s.allowance,
      used: s.used, left: unlimited ? null : Math.max(0, s.allowance - s.used),
      discount: MEMBER_DISCOUNT[s.tier], resets: nextReset() });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ---- POST /proxy/coach/credit-redeem { product: handle } → { url }
app.post('/proxy/coach/credit-redeem', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const handle = String(req.body.product || '').trim().toLowerCase();
    if (!handle) return res.status(400).json({ error: 'missing product' });
    const back = `/products/${encodeURIComponent(handle)}`;
    const s = await creditState(gid);

    const again = s.rows.find(r => r.live && r.fields.product_handle === handle);
    if (again) return res.json({ ok: true, reused: true, url: `/discount/${again.fields.code}?redirect=${back}` });

    if (NO_CREDIT.some(rx => rx.test(handle))) return res.json({ ok: false, noCredit: true, url: back });
    if (s.allowance !== Infinity && s.used >= s.allowance) {
      return res.json({ ok: false, out: true, discount: MEMBER_DISCOUNT[s.tier], resets: nextReset(), url: back });
    }

    const pj = await admin(`query($h:String!){ productByHandle(handle:$h){ id title priceRangeV2{ maxVariantPrice{ amount } } } }`, { h: handle });
    const p = pj.data?.productByHandle;
    if (!p) return res.status(404).json({ error: 'class not found: ' + handle });
    if (NO_CREDIT.some(rx => rx.test(handle) || rx.test(p.title))) return res.json({ ok: false, noCredit: true, url: back });
    const amount = String(p.priceRangeV2.maxVariantPrice.amount);

    const code = 'VCR-' + s.cid.slice(-4) + '-' + Math.random().toString(36).slice(2, 8).toUpperCase();
    const base = {
      title: `Village credit · ${p.title} · ${s.cid}`,
      code, startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + CODE_HOURS * 3600e3).toISOString(),
      usageLimit: 1, appliesOncePerCustomer: true,
      customerGets: { value: { discountAmount: { amount, appliesOnEachItem: false } }, items: { all: true } },
      combinesWith: { orderDiscounts: true, productDiscounts: true, shippingDiscounts: true }
    };
    const M = `mutation($d:DiscountCodeBasicInput!){ discountCodeBasicCreate(basicCodeDiscount:$d){ userErrors{ field message } } }`;
    let j = await admin(M, { d: { ...base, context: { customers: { add: [gid] } } } });
    let errs = j.data?.discountCodeBasicCreate?.userErrors || (j.errors || []);
    if (errs.length) {   // older API shape fallback
      j = await admin(M, { d: { ...base, customerSelection: { customers: { add: [gid] } } } });
      errs = j.data?.discountCodeBasicCreate?.userErrors || (j.errors || []);
    }
    if (errs.length) { console.error('[credit-redeem]', errs); return res.status(400).json({ error: errs.map(e => e.message).join('; ') }); }

    const mErr = await createMetaobject('credit_use', [
      { key: 'customer_id', value: s.cid }, { key: 'cycle', value: s.cycle },
      { key: 'product_handle', value: handle }, { key: 'code', value: code },
      { key: 'status', value: 'pending' }, { key: 'created_at', value: new Date().toISOString() }
    ]);
    if (mErr.length) console.error('[credit_use]', mErr);
    res.json({ ok: true, url: `/discount/${code}?redirect=${back}`,
      left: s.allowance === Infinity ? null : s.allowance - s.used - 1 });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  LIVING ROOM — who's here (in memory) + daily board notes (room_note)
//  room_note fields: author, author_name, text, tone, image_url, created_at
// ==========================================================================
const ROOM = new Map();               // customer gid -> { name, ts }
const ROOM_TTL = 2.5 * 60 * 1000;     // gone after 2.5 min without a ping
const ROOM_TONES = ['sage', 'sand', 'mist', 'blush', 'ink'];
function nyMidnightISO() {
  const now = new Date();
  const ny = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const mid = new Date(ny.getFullYear(), ny.getMonth(), ny.getDate());
  return new Date(mid.getTime() + (now - ny)).toISOString();
}

app.post('/proxy/coach/room-ping', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    if (req.body && req.body.leave) ROOM.delete(gid);
    else {
      const prev = ROOM.get(gid);
      ROOM.set(gid, { name: prev?.name || await getCustomerName(gid), ts: Date.now() });
    }
    const now = Date.now(), here = [];
    for (const [k, v] of ROOM) { if (now - v.ts > ROOM_TTL) ROOM.delete(k); else here.push({ name: v.name, me: k === gid }); }
    res.json({ ok: true, here });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.get('/proxy/coach/room-notes', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const me = req.query.logged_in_customer_id ? `gid://shopify/Customer/${req.query.logged_in_customer_id}` : null;
  try {
    const since = nyMidnightISO();
    const all = (await listMetaobjects('room_note')).filter(n => String(n.fields.created_at || '') >= since);
    all.sort((a, b) => String(b.fields.created_at || '').localeCompare(String(a.fields.created_at || '')));
    res.json({ ok: true, notes: all.slice(0, 40).map(n => ({
      id: n.id, name: n.fields.author_name || 'Villager', text: n.fields.text || '', tone: n.fields.tone || 'sage',
      image_url: n.fields.image_url || '', created_at: n.fields.created_at || '', mine: !!me && n.fields.author === me })) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/room-note', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const text = String(req.body.text ?? '').trim().slice(0, 120);
    const tone = ROOM_TONES.includes(req.body.tone) ? req.body.tone : 'sage';
    let image = String(req.body.image_url ?? '').trim();
    if (image && !/^https:\/\/cdn\.shopify\.com\//.test(image)) image = '';
    if (!text && !image) return res.status(400).json({ error: 'empty note' });
    const fields = [
      { key: 'author', value: gid }, { key: 'author_name', value: await getCustomerName(gid) },
      { key: 'text', value: text || ' ' }, { key: 'tone', value: tone },
      { key: 'created_at', value: new Date().toISOString() }
    ];
    if (image) fields.push({ key: 'image_url', value: image });
    const errs = await createMetaobject('room_note', fields);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/room-note-delete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const id = String(req.body.id || '');
    const n = (await listMetaobjects('room_note')).find(x => x.id === id);
    if (!n) return res.status(404).json({ error: 'note not found' });
    if (n.fields.author !== gid) return res.status(403).json({ error: 'not your note' });
    const j = await admin(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{message} } }`, { id });
    const errs = j.data?.metaobjectDelete?.userErrors;
    if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  LIVING ROOM CHAT — served from memory (fast polling), saved to room_chat
//  room_chat fields: author, author_name, created_at (single line), text (multi-line)
// ==========================================================================
const CHAT_DAYS = 7;                  // today plus the six days before it
const CHAT_MAX = 1000;                // most messages held in memory
const CHAT_SEND = 300;                // most messages sent to a page at once
let CHAT = [], CHAT_LOADING = null;
const chatSince = () => new Date(Date.parse(nyMidnightISO()) - (CHAT_DAYS - 1) * 864e5).toISOString();
async function chatWeek() {
  // Everyone who arrives while the history is loading waits for the same load.
  if (!CHAT_LOADING) {
    CHAT_LOADING = (async () => {
      const since = chatSince(), key = m => m.author + '|' + m.created_at;
      const rows = await listMetaobjects('room_chat');
      // Nothing back can also mean Shopify was busy, so look again in a minute.
      if (!rows.length) setTimeout(() => { CHAT_LOADING = null; }, 60e3).unref();
      const saved = rows.filter(n => String(n.fields.created_at || '') >= since);
      const have = new Set(CHAT.map(key));
      saved.forEach(n => {
        const m = { id: n.id, author: n.fields.author, name: n.fields.author_name || 'Villager', text: n.fields.text || '', created_at: n.fields.created_at };
        if (!have.has(key(m))) CHAT.push(m);
      });
      CHAT.sort((a, b) => a.created_at.localeCompare(b.created_at));
      CHAT = CHAT.slice(-CHAT_MAX);
    })().catch(e => { CHAT_LOADING = null; console.error('[room-chat load]', e); });
  }
  await CHAT_LOADING;
  const since = chatSince();
  if (CHAT.length && CHAT[0].created_at < since) CHAT = CHAT.filter(m => m.created_at >= since);
  return CHAT;
}
const chatOut = (m, me) => ({ id: m.id, name: m.name, text: m.text, created_at: m.created_at, mine: !!me && m.author === me });

app.get('/proxy/coach/room-chat', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const me = req.query.logged_in_customer_id ? `gid://shopify/Customer/${req.query.logged_in_customer_id}` : null;
  if (!me) return res.status(401).json({ error: 'not logged in' });
  try {
    const after = String(req.query.after || '');
    const list = (await chatWeek()).filter(m => !after || m.created_at > after).slice(-CHAT_SEND);
    res.json({ ok: true, messages: list.map(m => chatOut(m, me)) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/room-chat-send', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const text = String(req.body.text ?? '').trim().slice(0, 500);
    if (!text) return res.status(400).json({ error: 'empty message' });
    await chatWeek();
    const name = ROOM.get(gid)?.name || await getCustomerName(gid);
    const m = { id: 'c' + Date.now() + Math.random().toString(36).slice(2, 6), author: gid, name, text, created_at: new Date().toISOString() };
    CHAT.push(m); if (CHAT.length > CHAT_MAX) CHAT = CHAT.slice(-CHAT_MAX);
    createMetaobject('room_chat', [
      { key: 'author', value: gid }, { key: 'author_name', value: name },
      { key: 'text', value: text }, { key: 'created_at', value: m.created_at }
    ]).then(errs => { if (errs.length) console.error('[room_chat]', errs); }).catch(e => console.error('[room_chat]', e));
    notifyMentions(text, gid, name, 'chat');
    res.json({ ok: true, message: chatOut(m, gid) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  LIVING ROOM PRAYER BOX — room_prayer
//  single line: author, author_name, scope (village|team), anon (true|false), created_at
//  multi-line:  text, praying (comma list of customer ids)
// ==========================================================================
const prayingList = p => String(p.fields.praying || '').split(',').map(s => s.trim()).filter(Boolean);

app.get('/proxy/coach/room-prayers', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const cid = req.query.logged_in_customer_id;
  if (!cid) return res.status(401).json({ error: 'not logged in' });
  const me = `gid://shopify/Customer/${cid}`;
  try {
    const since = new Date(Date.now() - 7 * 864e5).toISOString();
    const all = (await listMetaobjects('room_prayer')).filter(p => p.fields.scope !== 'team' && String(p.fields.created_at || '') >= since);
    all.sort((a, b) => String(b.fields.created_at || '').localeCompare(String(a.fields.created_at || '')));
    res.json({ ok: true, prayers: all.slice(0, 30).map(p => {
      const list = prayingList(p);
      return { id: p.id, name: p.fields.anon === 'true' ? 'A Villager' : (p.fields.author_name || 'Villager'),
        text: (p.fields.text || '').trim(), created_at: p.fields.created_at || '',
        count: list.length, prayed: list.includes(String(cid)), mine: p.fields.author === me };
    }) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/room-prayer', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const text = String(req.body.text ?? '').trim().slice(0, 300);
    if (!text) return res.status(400).json({ error: 'empty request' });
    const scope = req.body.scope === 'team' ? 'team' : 'village';
    const anon = scope === 'village' && !!req.body.anon;
    const authorName = await getCustomerName(gid);
    const errs = await createMetaobject('room_prayer', [
      { key: 'author', value: gid }, { key: 'author_name', value: authorName },
      { key: 'text', value: text }, { key: 'scope', value: scope },
      { key: 'anon', value: anon ? 'true' : 'false' },
      { key: 'created_at', value: new Date().toISOString() }
    ]);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    if (scope === 'village') notifyMentions(text, gid, anon ? 'A Villager' : authorName, 'prayer');   // team requests stay private
    res.json({ ok: true, scope });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/room-pray', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const cid = String(gid).split('/').pop(), id = String(req.body.id || '');
    const p = (await listMetaobjects('room_prayer')).find(x => x.id === id && x.fields.scope !== 'team');
    if (!p) return res.status(404).json({ error: 'prayer not found' });
    let list = prayingList(p);
    list = list.includes(cid) ? list.filter(x => x !== cid) : list.concat(cid);
    const errs = await updateMetaobject(p.id, [{ key: 'praying', value: list.join(',') || ' ' }]);
    if (errs.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true, count: list.length, prayed: list.includes(cid) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/proxy/coach/room-prayer-delete', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const id = String(req.body.id || '');
    const p = (await listMetaobjects('room_prayer')).find(x => x.id === id);
    if (!p) return res.status(404).json({ error: 'prayer not found' });
    if (p.fields.author !== gid) return res.status(403).json({ error: 'not your request' });
    const j = await admin(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{message} } }`, { id });
    const errs = j.data?.metaobjectDelete?.userErrors;
    if (errs?.length) return res.status(400).json({ error: errs.map(e => e.message).join('; ') });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  @MENTIONS — metaobject `mention`
//  all single line text: to (customer gid), from_name, source
//  (circle|comment|lesson|chat|prayer), snippet, read (true|false), created_at
//  Taggable = members (membership tags, minus hidden profiles) + coaches.
// ==========================================================================
const cleanName = s => String(s || '').replace(/[\r\n@]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const drivePhoto = u => { const m = String(u || '').match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([\w-]+)/); return m ? `https://lh3.googleusercontent.com/d/${m[1]}=w200` : String(u || ''); };
let PEOPLE = null, PEOPLE_AT = 0;
async function people() {
  if (PEOPLE && Date.now() - PEOPLE_AT < 10 * 60e3) return PEOPLE;
  const map = new Map(), prof = {}, hidden = new Set();
  (await listMetaobjects('member_profile')).forEach(p => {
    const id = p.fields.customer_id || String(p.fields.customer || '').split('/').pop();
    if (!id) return;
    prof[id] = p.fields;
    if (String(p.fields.visible) === 'false') hidden.add(id);
  });
  const q = 'tag:Nourished_Membership OR tag:Empowered_Membership OR tag:Villager_Membership OR tag:Explorer_Membership OR tag:coach';
  let cursor = null;
  do {
    const j = await admin(`query($q:String!, $after:String){ customers(first:250, query:$q, after:$after){
        edges{ node{ id displayName firstName lastName } } pageInfo{ hasNextPage endCursor } } }`, { q, after: cursor });
    const c = j.data?.customers; if (!c) break;
    c.edges.forEach(({ node }) => {
      const id = node.id.split('/').pop(); if (hidden.has(id)) return;
      const pf = prof[id] || {};
      map.set(id, { id, name: cleanName(pf.display_name) || cleanName(node.displayName) || cleanName([node.firstName, node.lastName].filter(Boolean).join(' ')), photo: drivePhoto(pf.photo_url), coach: false });
    });
    cursor = c.pageInfo.hasNextPage ? c.pageInfo.endCursor : null;
  } while (cursor);
  (await listMetaobjects('coach')).forEach(c => {
    const id = c.fields.customer_id || String(c.fields.customer || '').split('/').pop(); if (!id) return;
    const cur = map.get(id) || { id, name: '', photo: '' };
    map.set(id, { id, name: cleanName(c.fields.name) || cur.name, photo: drivePhoto(c.fields.photo_url) || cur.photo, coach: true });
  });
  PEOPLE = [...map.values()].filter(p => p.name && p.name !== 'Villager').sort((a, b) => a.name.localeCompare(b.name));
  PEOPLE_AT = Date.now();
  return PEOPLE;
}

let MENTIONS = null, MENTIONS_AT = 0;
async function allMentions() {
  if (MENTIONS && Date.now() - MENTIONS_AT < 30e3) return MENTIONS;
  MENTIONS = await listMetaobjects('mention'); MENTIONS_AT = Date.now();
  return MENTIONS;
}

// ---- Mention emails (Resend) ----------------------------------------------
// Off until BOTH are set on Render:
//   RESEND_API_KEY  the same key the intake alert uses
//   MENTION_FROM    e.g. "The Village <village@novaessenceio.com>" (domain verified in Resend)
// Optional: MENTION_REPLY_TO, VILLAGE_URL
// A failed email never blocks the post or the in-portal mention.
const VILLAGE_URL = process.env.VILLAGE_URL || 'https://novaessenceio.com/pages/tribe';
const MENTION_REPLY_TO = process.env.MENTION_REPLY_TO || 'info@novaessenceio.com';
const MENTION_GAP = 15 * 60e3;            // at most one email per person every 15 minutes
const _mentionEmailed = new Map();        // customer id -> last sent (ms)
const MENTION_WHERE = { circle: 'a Village post', comment: 'a comment', lesson: 'a lesson discussion', chat: 'the Living Room chat', prayer: 'the prayer corner' };
const escHtml = s => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function emailMention(id, fromName, source, snippet) {
  if (!process.env.RESEND_API_KEY || !process.env.MENTION_FROM) return;
  if (Date.now() - (_mentionEmailed.get(id) || 0) < MENTION_GAP) return;
  _mentionEmailed.set(id, Date.now());
  try {
    const j = await admin(`query($id:ID!){ customer(id:$id){ firstName defaultEmailAddress{ emailAddress } } }`, { id: `gid://shopify/Customer/${id}` });
    const to = j.data?.customer?.defaultEmailAddress?.emailAddress;
    if (!to) throw new Error('no email address: ' + JSON.stringify(j.errors || 'none on file').slice(0, 300));
    const first = cleanName(j.data.customer.firstName) || 'Villager';
    const who = cleanName(fromName) || 'A Villager';
    const where = MENTION_WHERE[source] || 'the Village';
    const quote = source === 'prayer' ? '' : snippet;      // prayer words stay inside the Village
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
      body: JSON.stringify({
        from: process.env.MENTION_FROM, to, reply_to: MENTION_REPLY_TO,
        subject: `${who} mentioned you in the Village`,
        text: [`Hi ${first},`, '', `${who} mentioned you in ${where}.`, quote ? `\n"${quote}"\n` : '', `Join the conversation: ${VILLAGE_URL}`, '',
          'You are receiving this because you are a member of the NOVA EssenceIO Village. Reply to this email to turn mention alerts off.'].join('\n'),
        html: `<div style="background:#FBF2E8;padding:32px 16px;font-family:Jost,Arial,sans-serif;color:#333333"><div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:16px;padding:32px">
<p style="margin:0 0 16px;font-size:17px">Hi ${escHtml(first)},</p>
<p style="margin:0 0 20px;font-size:17px;line-height:1.5"><strong>${escHtml(who)}</strong> mentioned you in ${where}.</p>
${quote ? `<p style="margin:0 0 24px;padding:4px 0 4px 16px;border-left:3px solid #C9A227;font-size:16px;line-height:1.5">${escHtml(quote)}</p>` : ''}
<a href="${VILLAGE_URL}" style="display:inline-block;background:#3E5A2C;color:#ffffff;text-decoration:none;padding:13px 24px;border-radius:999px;font-size:16px">Join the conversation</a>
<p style="margin:28px 0 0;font-size:13px;line-height:1.5;color:#666666">You are receiving this because you are a member of the NOVA EssenceIO Village. Reply to this email to turn mention alerts off.</p>
</div></div>`
      })
    });
    if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 300)}`);
  } catch (e) { _mentionEmailed.delete(id); console.error('[mention email]', e.message || e); }
}

// Finds "@Full Name" tags in text and drops a mention row for each person. Fire-and-forget.
async function notifyMentions(text, fromGid, fromName, source) {
  try {
    if (!text || text.indexOf('@') < 0) return;
    const me = String(fromGid).split('/').pop();
    let scan = String(text).toLowerCase();
    const hit = new Set();
    for (const p of (await people()).slice().sort((a, b) => b.name.length - a.name.length)) {
      const tag = '@' + p.name.toLowerCase();
      const parts = scan.split(tag);
      if (parts.length < 2 || !parts.slice(1).some(rest => !/^[a-z0-9]/i.test(rest))) continue;
      scan = parts.join(' ');
      if (p.id !== me) hit.add(p.id);
      if (hit.size >= 10) break;
    }
    if (!hit.size) return;
    const snippet = String(text).replace(/\s+/g, ' ').trim().slice(0, 160);
    const now = new Date().toISOString();
    for (const id of hit) {
      const fields = [
        { key: 'to', value: `gid://shopify/Customer/${id}` }, { key: 'from_name', value: fromName || 'A Villager' },
        { key: 'source', value: source }, { key: 'snippet', value: snippet || ' ' },
        { key: 'read', value: 'false' }, { key: 'created_at', value: now }
      ];
      const errs = await createMetaobject('mention', fields);
      if (errs.length) console.error('[mention]', errs);
      emailMention(id, fromName, source, snippet);
    }
    MENTIONS = null;
  } catch (e) { console.error('[mention]', e); }
}

app.get('/proxy/coach/people', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  if (!req.query.logged_in_customer_id) return res.status(401).json({ error: 'not logged in' });
  try { res.json({ ok: true, people: await people() }); }
  catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

app.get('/proxy/coach/mentions', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  const cid = req.query.logged_in_customer_id;
  if (!cid) return res.status(401).json({ error: 'not logged in' });
  const me = `gid://shopify/Customer/${cid}`;
  try {
    const mine = (await allMentions()).filter(m => m.fields.to === me)
      .sort((a, b) => String(b.fields.created_at || '').localeCompare(String(a.fields.created_at || '')));
    res.json({ ok: true, unread: mine.filter(m => m.fields.read !== 'true').length, items: mine.slice(0, 30).map(m => ({
      id: m.id, from: m.fields.from_name || 'A Villager', source: m.fields.source || '',
      snippet: (m.fields.snippet || '').trim(), created_at: m.fields.created_at || '', read: m.fields.read === 'true' })) });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ---- POST /proxy/coach/mentions-read  { ids?: [...] }  (no ids = all)
app.post('/proxy/coach/mentions-read', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : null;
    const todo = (await allMentions()).filter(m => m.fields.to === gid && m.fields.read !== 'true' && (!ids || ids.includes(m.id)));
    for (const m of todo) { await updateMetaobject(m.id, [{ key: 'read', value: 'true' }]); m.fields.read = 'true'; }
    res.json({ ok: true, marked: todo.length });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
});

// ==========================================================================
//  PRIVATE MESSAGES — one member and one coach — metaobject `private_message`
//  member_name, member (customer id), coach (coach entry id, number only),
//  sender (member|coach), text (multi-line), created_at, read (true|false)
//  Rules, all checked here and never in the page:
//   • a member only ever sees rows where member = her own customer id
//   • a coach only ever sees rows for the coach profile linked to her account
//   • one account per coach: the profile's `customer`, else its `customer_id`
//   • a coach can start a conversation only with her own clients (client_assignment)
//   • the founder (FOUNDER_CUSTOMER_ID on Render) can start one with any active member
//   • a member can mute a coach (metaobject `message_mute`: member, coach, created_at)
//   • storefront access to the table is off, and message text is never logged or emailed
// ==========================================================================
const PM_MAX = 2000, PM_TTL = 5 * 60e3, PM_GAP = 15 * 60e3;
const bareId = v => String(v || '').trim().split('/').pop();
const coachAccount = c => bareId(c.fields.customer) || bareId(c.fields.customer_id);
const isMemberTag = t => /^(nourished|empowered|villager|explorer)_membership$/.test(t) || t.includes('explorer');
let PM = [], PM_AT = 0, PM_LOADING = null, PM_COACHES = null, PM_COACHES_AT = 0;
let PM_MEMBERS = null, PM_MEMBERS_AT = 0, PM_MUTES = null, PM_MUTES_AT = 0;
const isFounder = cid => !!process.env.FOUNDER_CUSTOMER_ID && cid === String(process.env.FOUNDER_CUSTOMER_ID).trim();
const _pmEmailed = new Map(), _pmRate = new Map();

// Unlike listMetaobjects, a failed page is an error here, so nobody is shown an empty inbox by mistake.
async function pmRows(type = 'private_message') {
  const out = []; let after = null;
  do {
    const j = await admin(`query($type:String!, $after:String){ metaobjects(type:$type, first:250, after:$after){ nodes{ id fields{ key value } } pageInfo{ hasNextPage endCursor } } }`, { type, after });
    const c = j.data?.metaobjects;
    if (!c) throw new Error('could not load ' + type + ': ' + JSON.stringify(j.errors || 'no reply').slice(0, 300));
    c.nodes.forEach(n => out.push({ id: n.id, fields: Object.fromEntries(n.fields.map(f => [f.key, f.value])) }));
    after = c.pageInfo?.hasNextPage ? c.pageInfo.endCursor : null;
  } while (after);
  return out;
}
async function pmAll() {
  if (Date.now() - PM_AT < PM_TTL) return PM;
  if (!PM_LOADING) {
    const began = Date.now();
    PM_LOADING = pmRows().then(rows => {
      const list = rows.map(r => ({ id: r.id, member: bareId(r.fields.member), member_name: r.fields.member_name || 'Villager', coach: bareId(r.fields.coach),
        sender: r.fields.sender === 'coach' ? 'coach' : 'member', text: r.fields.text || '', created_at: r.fields.created_at || '', read: r.fields.read === 'true' }));
      const have = new Set(list.map(m => m.id)), was = new Map(PM.map(m => [m.id, m]));
      list.forEach(m => { if (was.get(m.id)?.read) m.read = true; });                                          // read a moment ago, still saving
      PM.forEach(m => { if (!have.has(m.id) && Date.parse(m.created_at) > began - 60e3) list.push(m); });      // sent while this was loading
      PM = list.sort((a, b) => a.created_at.localeCompare(b.created_at)); PM_AT = Date.now();
    }).finally(() => { PM_LOADING = null; });
  }
  await PM_LOADING;
  return PM;
}
async function pmCoaches() {
  if (PM_COACHES && Date.now() - PM_COACHES_AT < 60e3) return PM_COACHES;
  const rows = await listMetaobjects('coach');
  if (!rows.length && PM_COACHES) return PM_COACHES;
  PM_COACHES = rows.filter(c => cleanName(c.fields.name) && coachAccount(c)).map(c => ({ id: bareId(c.id), account: coachAccount(c),
    name: cleanName(c.fields.name), title: c.fields.title || 'NOVA Wellness Coach', photo: drivePhoto(c.fields.photo_url) }));
  PM_COACHES_AT = Date.now();
  return PM_COACHES;
}
// Active members (by membership tag), with the name they chose for the Village.
async function pmMembers() {
  if (PM_MEMBERS && Date.now() - PM_MEMBERS_AT < PM_TTL) return PM_MEMBERS;
  const chosen = {}, out = []; let after = null;
  (await listMetaobjects('member_profile')).forEach(p => { const id = bareId(p.fields.customer_id) || bareId(p.fields.customer); if (id) chosen[id] = cleanName(p.fields.display_name); });
  do {
    const j = await admin(`query($q:String!, $after:String){ customers(first:250, query:$q, after:$after){ nodes{ id displayName tags defaultEmailAddress{ emailAddress } } pageInfo{ hasNextPage endCursor } } }`,
      { q: 'tag:Nourished_Membership OR tag:Empowered_Membership OR tag:Villager_Membership OR tag:Explorer_Membership', after });
    const c = j.data?.customers;
    if (!c) throw new Error('could not load members: ' + JSON.stringify(j.errors || 'no reply').slice(0, 300));
    c.nodes.forEach(n => { const id = bareId(n.id); out.push({ id, name: chosen[id] || cleanName(n.displayName) || 'Villager', email: String(n.defaultEmailAddress?.emailAddress || '').toLowerCase() }); });
    after = c.pageInfo?.hasNextPage ? c.pageInfo.endCursor : null;
  } while (after);
  PM_MEMBERS = out.sort((a, b) => a.name.localeCompare(b.name)); PM_MEMBERS_AT = Date.now();
  return PM_MEMBERS;
}
// Client rows for these coach profiles, each joined to the member's account when she has an active one.
async function pmClients(coachIds) {
  const members = await pmMembers();
  return (await pmRows('client_assignment')).filter(a => coachIds.includes(bareId(a.fields.coach)) && a.fields.status !== 'Paused').map(a => {
    const id = bareId(a.fields.customer_id), email = String(a.fields.member_email || '').trim().toLowerCase();
    return { row: a, account: members.find(m => id ? m.id === id : !!email && m.email === email) || null };
  });
}
// The members this coach may write to first.
async function pmReachable(cid, coachIds) {
  if (isFounder(cid)) return (await pmMembers()).filter(m => m.id !== cid);
  const seen = new Map();
  (await pmClients(coachIds)).forEach(c => { if (c.account && c.account.id !== cid) seen.set(c.account.id, c.account); });
  return [...seen.values()];
}
async function pmMutes() {
  if (PM_MUTES && Date.now() - PM_MUTES_AT < PM_TTL) return PM_MUTES;
  PM_MUTES = (await pmRows('message_mute')).map(r => ({ id: r.id, member: bareId(r.fields.member), coach: bareId(r.fields.coach) })); PM_MUTES_AT = Date.now();
  return PM_MUTES;
}
const pmMuted = async (member, coach) => (await pmMutes()).some(x => x.member === member && x.coach === coach);
const pmOut = (m, as) => ({ id: m.id, text: m.text, created_at: m.created_at, mine: m.sender === as });
function pmThreads(rows, as, keyOf) {
  const map = new Map();
  rows.forEach(m => {
    const k = keyOf(m), t = map.get(k) || { with: k, unread: 0 };
    t.last = m.text.replace(/\s+/g, ' ').slice(0, 90); t.last_mine = m.sender === as; t.at = m.created_at; t.member_name = m.member_name;
    if (m.sender !== as && !m.read) t.unread++;
    map.set(k, t);
  });
  return [...map.values()].sort((a, b) => b.at.localeCompare(a.at));
}
// Who is asking, which side they are on, and the one conversation they may touch.
async function pmConversation(cid, as, other) {
  const coaches = await pmCoaches(), withId = bareId(other);
  if (!/^\d+$/.test(withId)) return { status: 400, error: 'Pick a conversation first.' };
  if (as === 'coach') {
    const mine = coaches.filter(c => c.account === cid).map(c => c.id);
    if (!mine.length) return { status: 403, error: 'Coaches only.' };
    const rows = (await pmAll()).filter(m => m.member === withId && mine.includes(m.coach));
    if (!rows.length) {
      const m = (await pmReachable(cid, mine)).find(x => x.id === withId);
      if (!m) return { status: 404, error: 'You can start a conversation with your own clients. Other members can write to you first.' };
      return { rows, coach: coaches.find(c => c.id === mine[0]), member: withId, member_name: m.name, to: withId };
    }
    const coach = coaches.find(c => c.id === rows[rows.length - 1].coach);
    return { rows, coach, member: withId, member_name: rows[rows.length - 1].member_name, to: withId };
  }
  const coach = coaches.find(c => c.id === withId);
  if (!coach) return { status: 404, error: 'This coach is not taking messages right now.' };
  if (coach.account === cid) return { status: 400, error: 'This is your own coach profile.' };
  return { rows: (await pmAll()).filter(m => m.member === cid && m.coach === withId), coach, member: cid, to: coach.account };
}
const pmFail = (res, e) => { console.error('[private message]', e?.message || e); res.status(500).json({ error: 'Something went wrong. Please try again.' }); };

app.get('/proxy/coach/messages', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  res.set('Cache-Control', 'private, no-store');
  try {
    const cid = bareId(gid), coaches = await pmCoaches(), all = await pmAll();
    const mine = coaches.filter(c => c.account === cid).map(c => c.id);
    const asMember = pmThreads(all.filter(m => m.member === cid), 'member', m => m.coach).map(t => {
      const c = coaches.find(x => x.id === t.with);
      return { ...t, member_name: undefined, name: c?.name || 'Former coach', photo: c?.photo || '', closed: !c };
    });
    const asCoach = mine.length ? pmThreads(all.filter(m => mine.includes(m.coach)), 'coach', m => m.member).map(t => ({ ...t, member_name: undefined, name: t.member_name, photo: '' })) : [];
    const reach = mine.length ? (await pmReachable(cid, mine)).map(({ id, name }) => ({ id, name })) : [];
    res.json({ ok: true, is_coach: mine.length > 0, founder: mine.length > 0 && isFounder(cid), member: asMember, coach: asCoach, reach,
      coaches: coaches.filter(c => c.account !== cid).map(({ id, name, title, photo }) => ({ id, name, title, photo })) });
  } catch (e) { pmFail(res, e); }
});

app.get('/proxy/coach/messages-thread', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  res.set('Cache-Control', 'private, no-store');
  try {
    const as = req.query.as === 'coach' ? 'coach' : 'member';
    const t = await pmConversation(bareId(gid), as, req.query.with);
    if (t.error) return res.status(t.status).json({ error: t.error });
    const fresh = t.rows.filter(m => m.sender !== as && !m.read);
    fresh.forEach(m => { m.read = true; });
    res.json({ ok: true, name: as === 'coach' ? t.member_name : t.coach.name, muted: as === 'member' && await pmMuted(t.member, t.coach.id), messages: t.rows.slice(-200).map(m => pmOut(m, as)) });
    for (const m of fresh) await updateMetaobject(m.id, [{ key: 'read', value: 'true' }]).catch(e => console.error('[private message read]', e?.message || e));
  } catch (e) { if (res.headersSent) console.error('[private message read]', e?.message || e); else pmFail(res, e); }
});

app.post('/proxy/coach/message-send', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const cid = bareId(gid), as = req.body?.as === 'coach' ? 'coach' : 'member';
    const text = String(req.body?.text ?? '').trim();
    if (!text) return res.status(400).json({ error: 'Write a message first.' });
    if (text.length > PM_MAX) return res.status(400).json({ error: `Please keep it under ${PM_MAX} characters.` });
    const t = await pmConversation(cid, as, req.body?.with);
    if (t.error) return res.status(t.status).json({ error: t.error });
    if (as === 'member' && !(await getCustomerTags(gid)).some(x => isMemberTag(x) || x === 'coach')) return res.status(403).json({ error: 'Messages are for active Village members.' });
    if (await pmMuted(t.member, t.coach.id)) return res.status(403).json({ error: as === 'coach' ? 'This member is not taking private messages right now.' : 'You muted this coach. Unmute to write.' });
    const recent = (_pmRate.get(cid) || []).filter(x => Date.now() - x < 60e3);
    if (recent.length >= 15) return res.status(429).json({ error: 'That is a lot at once. Give it a minute.' });
    _pmRate.set(cid, [...recent, Date.now()]);

    let member_name = t.member_name;
    if (as === 'member') member_name = cleanName((await findByCustomer('member_profile', gid))?.fields.display_name) || cleanName(await getCustomerName(gid)) || 'Villager';
    const m = { member: t.member, member_name, coach: t.coach.id, sender: as, text, created_at: new Date().toISOString(), read: false };
    const j = await admin(`mutation($fields:[MetaobjectFieldInput!]!){ metaobjectCreate(metaobject:{type:"private_message", fields:$fields}){ metaobject{ id } userErrors{ field message } } }`,
      { fields: Object.entries(m).map(([key, value]) => ({ key, value: String(value) })) });
    m.id = j.data?.metaobjectCreate?.metaobject?.id;
    if (!m.id) throw new Error('not saved: ' + JSON.stringify(j.data?.metaobjectCreate?.userErrors || j.errors || 'no reply').slice(0, 300));
    PM.push(m);
    res.json({ ok: true, message: pmOut(m, as) });
    emailPrivate(t.to, as === 'coach' ? t.coach.name : member_name, `${t.coach.id}:${t.member}:${as}`);
  } catch (e) { pmFail(res, e); }
});

// ---- a member mutes or unmutes one coach  { with: coach id, mute: true|false }
app.post('/proxy/coach/message-mute', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  try {
    const t = await pmConversation(bareId(gid), 'member', req.body?.with);
    if (t.error) return res.status(t.status).json({ error: t.error });
    const have = (await pmMutes()).filter(x => x.member === t.member && x.coach === t.coach.id);
    if (req.body?.mute && !have.length) {
      const j = await admin(`mutation($fields:[MetaobjectFieldInput!]!){ metaobjectCreate(metaobject:{type:"message_mute", fields:$fields}){ metaobject{ id } userErrors{ message } } }`,
        { fields: [{ key: 'member', value: t.member }, { key: 'coach', value: t.coach.id }, { key: 'created_at', value: new Date().toISOString() }] });
      const id = j.data?.metaobjectCreate?.metaobject?.id;
      if (!id) throw new Error('mute not saved: ' + JSON.stringify(j.data?.metaobjectCreate?.userErrors || j.errors || 'no reply').slice(0, 300));
      PM_MUTES.push({ id, member: t.member, coach: t.coach.id });
    }
    if (!req.body?.mute) for (const x of have) {
      const j = await admin(`mutation($id:ID!){ metaobjectDelete(id:$id){ deletedId userErrors{ message } } }`, { id: x.id });
      if (!j.data?.metaobjectDelete?.deletedId) throw new Error('unmute not saved');
      PM_MUTES = PM_MUTES.filter(y => y.id !== x.id);
    }
    res.json({ ok: true, muted: !!req.body?.mute });
  } catch (e) { pmFail(res, e); }
});

// ---- My Clients: only the rows matched to the signed-in coach's own profile
app.get('/proxy/coach/my-clients', async (req, res) => {
  const gid = guard(req, res); if (!gid) return;
  res.set('Cache-Control', 'private, no-store');
  try {
    const cid = bareId(gid), mine = (await pmCoaches()).filter(c => c.account === cid).map(c => c.id);
    if (!mine.length) return res.json({ ok: true, is_coach: false, clients: [] });
    const list = v => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };
    res.json({ ok: true, is_coach: true, clients: (await pmClients(mine)).map(({ row: { fields: f }, account }) => ({
      name: f.member_name || account?.name || 'Member', tier: f.member_tier || 'Member', photo: drivePhoto(f.member_photo), pillars: list(f.focus_pillars),
      next: f.next_session || 'Not scheduled', since: f.member_since || '', note: f.note || '', booked: f.source === 'booking_link',
      chat: account && account.id !== cid ? account.id : '', email: account ? '' : (f.member_email || '') })) });
  } catch (e) { pmFail(res, e); }
});

// Says who wrote and links to the Village. The message itself is never in the email.
async function emailPrivate(id, fromName, key) {
  if (!process.env.RESEND_API_KEY || !process.env.MENTION_FROM) return;
  if (Date.now() - (_pmEmailed.get(key) || 0) < PM_GAP) return;
  _pmEmailed.set(key, Date.now());
  try {
    const j = await admin(`query($id:ID!){ customer(id:$id){ firstName defaultEmailAddress{ emailAddress } } }`, { id: `gid://shopify/Customer/${id}` });
    const to = j.data?.customer?.defaultEmailAddress?.emailAddress;
    if (!to) throw new Error('no email address on file');
    const first = cleanName(j.data.customer.firstName) || 'Villager', who = cleanName(fromName) || 'Someone';
    const note = 'For your privacy, the message is only shown inside the Village. Please read and reply there, not by email.';
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
      body: JSON.stringify({
        from: process.env.MENTION_FROM, to, reply_to: MENTION_REPLY_TO,
        subject: `${who} sent you a private message in the Village`,
        text: [`Hi ${first},`, '', `${who} sent you a private message.`, '', `Read it in the Village: ${VILLAGE_URL}#messages`, '', note].join('\n'),
        html: `<div style="background:#FBF2E8;padding:32px 16px;font-family:Jost,Arial,sans-serif;color:#333333"><div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:16px;padding:32px">
<p style="margin:0 0 16px;font-size:17px">Hi ${escHtml(first)},</p>
<p style="margin:0 0 24px;font-size:17px;line-height:1.5"><strong>${escHtml(who)}</strong> sent you a private message.</p>
<a href="${VILLAGE_URL}#messages" style="display:inline-block;background:#3E5A2C;color:#ffffff;text-decoration:none;padding:13px 24px;border-radius:999px;font-size:16px">Read it in the Village</a>
<p style="margin:28px 0 0;font-size:13px;line-height:1.5;color:#666666">${note}</p>
</div></div>`
      })
    });
    if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 300)}`);
  } catch (e) { _pmEmailed.delete(key); console.error('[private message email]', e.message || e); }
}

// ---- health check ---------------------------------------------------------
app.get('/', (_req, res) => res.send('NOVA Coach Studio API is running.'));

// ---- DEBUG: what scopes does the live token actually have? -----------------
// Visit through the proxy while signed in: /apps/coach/whoami
app.get('/proxy/coach/whoami', async (req, res) => {
  if (!verifyProxy(req.query)) return res.status(401).json({ error: 'bad signature' });
  try {
    await getToken(); // refreshes _lastTokenScopes
    const j = await admin(`{ currentAppInstallation { accessScopes { handle } } }`, {});
    const granted = (j.data?.currentAppInstallation?.accessScopes || []).map(s => s.handle);
    res.json({ ok: true, token_scope: _lastTokenScopes, installation_scopes: granted });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`NOVA Coach Studio API v2 listening on :${PORT}`));
