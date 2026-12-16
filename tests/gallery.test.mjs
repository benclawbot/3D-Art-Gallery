import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

// Transpile the checked-in handlers in memory. Only synthetic sessions and
// an in-memory bucket are provided; tests never connect to a live gallery.
function load(path, imports = {}) {
  const text = readFileSync(new URL("../app/" + path + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name) => {
    if (!(name in imports)) throw new Error("Unexpected dependency: " + name);
    return imports[name];
  });
  return exports;
}
const storage = load("lib/gallery-store");
const draft = load("lib/draft");

function fixture() {
  const id = "a".repeat(32);
  const objects = new Map();
  let who = "artist";
  const bucket = {
    async get(key) {
      const item = objects.get(key);
      return item && { etag: item.etag, json: async () => JSON.parse(item.body), body: item.body };
    },
    async put(key, body, { onlyIf } = {}) {
      const existing = objects.get(key);
      if (onlyIf?.etagMatches && onlyIf.etagMatches !== existing?.etag) return null;
      if (onlyIf?.etagDoesNotMatch === "*" && existing) return null;
      objects.set(key, { etag: crypto.randomUUID(), body });
      return objects.get(key);
    },
    async list({ prefix }) {
      return { objects: [...objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })) };
    },
  };
  const route = (suffix, root) => load("api/gallery/[id]/" + suffix + "route", {
    "cloudflare:workers": { env: { BUCKET: bucket } },
    [root + "chatgpt-auth"]: { getChatGPTUser: async () => who ? { userId: who } : null },
    [root + "lib/gallery-store"]: storage,
  });
  const gallery = route("", "../../../");
  const images = route("image/[index]/", "../../../../../");
  const publish = route("publish/", "../../../../");
  const params = { params: Promise.resolve({id, index:"0"}) };
  const url = "https://gallery.example/api/gallery/" + id;
  return {
    bucket, id,
    signIn: (name) => { who = name; },
    read: () => gallery.GET(new Request(url),params),
    photo: () => images.GET(new Request(url+"/image/0"),params),
    revoke: (origin = "https://gallery.example") => gallery.DELETE(new Request(url, {
      method: "DELETE", headers: { origin, "x-stillroom-action": "unpublish" },
    }), params),
    publish: (photos) => publish.POST(new Request(url + "/publish", {
      method: "POST", body: JSON.stringify({ title: "Studio", photos }),
    }), params),
  };
}

test("new publication accepts only explicit captions, not filenames", async () => {
  const app = fixture();
  const owner = await storage.ownerKey("artist");
  for (let i = 0; i < 2; i++) await app.bucket.put(storage.photoKey(owner, app.id, i), "image");
  const response = await app.publish([
    { width: 100, height: 150, name: "private.jpg" },
    { width: 125, height: 145, name: "secret", caption: " A new title " },
  ]);
  assert.equal(response.status, 201);
  const saved = await app.bucket.get(storage.manifestKey(app.id));
  assert.doesNotMatch(saved.body, /private.jpg|secret/);
  const gallery = await (await app.read()).json();
  assert.deepEqual(gallery.photos.map(p => p.name), ["Photograph 1", "A new title"]);
  assert.equal(gallery.owner, undefined);
});

test("old filenames redacted, owner-only revocation stops both public routes and prevents link reuse", async () => {
  const app = fixture();
  const owner = await storage.ownerKey("artist");
  const photos = [{width: 640, height: 480, name: "sensitive-name"}];
  await app.bucket.put(storage.manifestKey(app.id), JSON.stringify({owner, id:app.id, photos, title:"Legacy"}));
  await app.bucket.put(storage.photoKey(owner, app.id, 0), "image");
  app.signIn(null);
  assert.doesNotMatch(await (await app.read()).text(), /sensitive-name/);
  assert.equal((await app.revoke()).status,401);
  app.signIn("other");
  assert.equal((await app.revoke()).status,403);
  app.signIn("artist");
  assert.equal((await app.revoke("https://wrong.example")).status,403);
  const image = await app.photo();
  assert.equal(image.status,200);
  assert.equal(image.headers.get("cache-control"),"no-store");
  assert.equal((await app.revoke()).status,204);
  assert.equal((await app.revoke()).status,204);
  assert.equal((await app.read()).status,404);
  assert.equal((await app.photo()).status,404);
  assert.equal((await app.publish(photos)).status,409);
  assert.equal((await app.read()).status,404);
});

test("stale unpublish cannot overwrite a changed manifest", async () => {
  const app = fixture();
  const owner = await storage.ownerKey("artist");
  await app.bucket.put(storage.manifestKey(app.id), JSON.stringify({owner, id:app.id, photos:[], title:"Legacy"}));
  const put = app.bucket.put;
  app.bucket.put = async (key, body, options) => {
    await put(key, JSON.stringify({owner, id:app.id, photos:[], title:"Newer"}));
    return put(key, body, options);
  };
  assert.equal((await app.revoke()).status,409);
  assert.equal((await (await app.read()).json()).title,"Newer");
});

test("only accepted photos consume the remaining slots", async () => {
  const files = ["text/plain", "image/jpeg", "image/jpeg", "image/png", "image/webp"].map((type, i) => new File(["test"], "photo"+i, {type}));
  const result = await draft.importPhotos(files, 2, async (file,index) => {
    if (index === 1) throw new Error("corrupt");
    return file.name;
  });
  assert.deepEqual(result, {accepted:["photo2","photo3"],invalid:2,overflow:1});
});

test("title writes coalesce; rejected saves can be retried without stale success", async () => {
  const writes = [], states = [];
  const writer = draft.draftWriter(async value => {
    writes.push(value);
    if (writes.length === 1) throw new Error("No space");
  }, status => states.push(status));
  writer.queue("F",500);
  writer.queue("Fo",500);
  writer.queue("Forest",500);
  await assert.rejects(writer.flush(),/No space/);
  assert.equal(states.at(-1),"failed");
  writer.queue("Forest");
  await writer.flush();
  assert.equal(states.at(-1),"saved");
  assert.deepEqual(writes,["Forest","Forest"]);
});

test("immediate photo changes cannot be overtaken by slow writes", async () => {
  const writes = [], states = [];
  const writer = draft.draftWriter(async (id) => {
    if (id === 1) await new Promise(resolve => setTimeout(resolve,15));
    writes.push(id);
  }, state => states.push(state));
  writer.queue(1);
  writer.queue(2);
  await writer.flush();
  assert.deepEqual(writes,[1,2]);
  assert.deepEqual(states,["pending","pending","saved"]);
});

test("IndexedDB operation exceptions reject and close the connection", async (t) => {
  const old = globalThis.indexedDB;
  t.after(() => { globalThis.indexedDB = old; });
  let closed = false;
  globalThis.indexedDB = {
    open() {
      const request = { result: {
        close() { closed = true; },
        transaction() { return { objectStore() { return {}; } }; },
      }};
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  await assert.rejects(draft.draftTransaction("readwrite", () => { throw new Error("Cannot clone"); }), /Cannot clone/);
  assert.equal(closed,true);
});
