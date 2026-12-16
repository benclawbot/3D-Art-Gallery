"use client";

/* eslint @next/next/no-html-link-for-pages: "off" -- Use document navigation for the hosted gallery. */

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ImagePlus, Link2, LoaderCircle, X } from "lucide-react";
import ExhibitionView from "./exhibition";
import GalleryWorld from "./world";
import { defaultTitle, demoArtworks, type Artwork } from "./lib/exhibition";

import { draftTransaction, draftWriter, importPhotos, type SaveStatus } from "./lib/draft";

const maxPhotos = 50;
type DraftPhoto = { file: File; caption?: string; width: number; height: number; key: string };
type Photo = DraftPhoto & Artwork;
type Draft = { photos: DraftPhoto[]; title: string };
type Attempt = { id: string; photos: Photo[]; title: string; uploaded: Set<number> };

export default function Home() {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [title, setTitle] = useState("");
  const [ready, setReady] = useState(false);
  const [preview, setPreview] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [signedIn, setSignedIn] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [readFailed, setReadFailed] = useState(false);
  const [memoryOnly, setMemoryOnly] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const writer = useMemo(() => draftWriter<Draft>(async (draft) => {
    await draftTransaction("readwrite", (store) => store.put(draft, "current"));
  }, setSaveStatus), []);
  const picker = useRef<HTMLInputElement>(null);
  const attempt = useRef<Attempt | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/session", { cache: "no-store" })
      .then((response) => response.json<{ signedIn: boolean }>())
      .then((data) => { if (active) setSignedIn(Boolean(data.signedIn)); })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    draftTransaction<Draft | undefined>("readonly", (store) => store.get("current"))
      .then((draft) => {
        if (!active) return;
        if (draft !== undefined) {
          if (!Array.isArray(draft.photos) || typeof draft.title !== "string") throw new Error("Unreadable draft");
          // Never reuse a legacy name: it was the original filename stem.
          setPhotos(draft.photos.slice(0, maxPhotos).map((photo) => ({
            ...photo, name: typeof photo.caption === "string" ? photo.caption : "", url: URL.createObjectURL(photo.file),
          })));
          setTitle(draft.title);
          setSaveStatus("saved");
        }
        setReady(true);
      })
      .catch(() => { if (active) setReadFailed(true); });
    return () => { active = false; };
  }, [restoreAttempt]);

  useEffect(() => {
    const flush = () => { if (document.hidden) void writer.flush().catch(() => {}); };
    document.addEventListener("visibilitychange", flush);
    return () => document.removeEventListener("visibilitychange", flush);
  }, [writer]);

  function saveDraft(next: Photo[], nextTitle: string, delay = 0) {
    if (memoryOnly) return;
    writer.queue({
      photos: next.map(({ file, name, width, height, key }) => ({ file, caption: name, width, height, key })),
      title: nextTitle,
    }, delay);
  }

  function updatePhotos(next: Photo[], delay = 0) {
    setPhotos(next);
    saveDraft(next, title, delay);
  }

  async function choosePhotos(files: FileList | null) {
    if (!files || busy || preparing || !ready) return;
    const available = maxPhotos - photos.length;
    if (!available) return setError("This exhibition already has 50 photographs.");
    const incoming = Array.from(files);
    if (!incoming.length) return;
    setError("");
    setPreparing(true);
    const { accepted, invalid, overflow } = await importPhotos(incoming, available, async (file, i) => {
      setProgress(`Preparing file ${i + 1} of ${incoming.length}`);
      const photo = await prepare(file);
      return { ...photo, name: "", url: URL.createObjectURL(photo.file) };
    });
    if (accepted.length) updatePhotos([...photos, ...accepted]);
    setError([
      invalid ? `${invalid} unreadable or unsupported file${invalid === 1 ? "" : "s"}.` : "",
      overflow ? `${overflow} more not imported: the 50-photo limit was reached.` : "",
    ].filter(Boolean).join(" "));
    setPreparing(false);
    setProgress("");
    if (picker.current) picker.current.value = "";
  }

  function movePhoto(index: number, shift: number) {
    const next = [...photos];
    const target = index + shift;
    if (target < 0 || target >= photos.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    updatePhotos(next);
  }
  function removePhoto(index: number) {
    URL.revokeObjectURL(photos[index].url);
    updatePhotos(photos.filter((_, i) => i !== index));
  }

  async function signIn() {
    setBusy(true);
    setError("");
    try {
      if (memoryOnly) throw new Error("Draft storage unavailable");
      saveDraft(photos, title);
      await writer.flush();
      window.location.assign("/signin-with-chatgpt?return_to=%2F");
    } catch {
      setError("This browser couldn't save your draft for sign-in. Sign in first, then select your photographs again.");
      setBusy(false);
    }
  }

  async function publish() {
    if (!photos.length || busy || preparing) return;
    setBusy(true);
    setError("");
    try {
      if (!attempt.current || attempt.current.photos !== photos || attempt.current.title !== title) {
        attempt.current = { id: crypto.randomUUID().replaceAll("-", ""), photos, title, uploaded: new Set() };
      }
      const { id, uploaded } = attempt.current;
      for (const [i, { file }] of photos.entries()) {
        if (uploaded.has(i)) continue;
        setProgress(`Uploading ${i + 1} of ${photos.length}`);
        const response = await fetch(`/api/gallery/${id}/photo/${i}`, {
          method: "PUT",
          headers: { "content-type": file.type },
          body: file,
        });
        if (!response.ok) throw new Error(await responseError(response, `Photograph ${i + 1} could not be uploaded.`));
        uploaded.add(i);
      }
      setProgress("Publishing your gallery");
      const response = await fetch(`/api/gallery/${id}/publish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: title.trim() || defaultTitle,
          photos: photos.map(({ name, width, height }) => ({ caption: name.trim() || undefined, width, height })),
        }),
      });
      if (!response.ok) throw new Error(await responseError(response, "Publishing is temporarily unavailable."));
      if (!memoryOnly) {
        await writer.flush().catch(() => {});
        await draftTransaction("readwrite", (store) => store.delete("current")).catch(() => {});
      }
      window.location.assign(`/g/${id}`);
    } catch (cause) {
      setError(cause instanceof Error ? `${cause.message} You can try publishing again.` : "Publishing failed. Try again.");
      setBusy(false);
      setProgress("");
    }
  }

  if (preview) {
    return <ExhibitionView onExit={() => setPreview(false)} gallery={{ id: "draft", title: title.trim() || defaultTitle, photos }} />;
  }
  const working = busy || preparing;
  return (
    <main className="create-screen">
      <header className="topbar">
        <a href="/" className="wordmark">stillroom<span>.</span></a>
        <a className="text-button" href="/g/demo">Visit the sample <ArrowRight size={16} /></a>
      </header>
      <section className="intro">
        <div className="intro-copy">
          <h1>Give your photos <em>room to breathe.</em></h1>
          <p className="intro-text">Turn up to 50 photographs into a gallery you can walk through. Invite anyone with a link.</p>
          <a className="entry-link" href="#create">Create an exhibition <ArrowRight size={17} /></a>
        </div>
        <figure className="gallery-preview">
          <div className="preview-stage"><GalleryWorld artworks={demoArtworks} preview minimumRooms={3} /></div>
          <figcaption><span>The Shape of Quiet</span><a href="/g/demo">Enter sample exhibition <ArrowRight size={15} /></a></figcaption>
        </figure>
      </section>
      <section className="create-area" id="create">
        <div className="create-heading">
          <h2>Choose your photographs</h2>
          <span>{photos.length} / {maxPhotos}</span>
        </div>
        {readFailed && <p className="draft-status error-line" role="alert">
          Could not open the saved draft. Close other Stillroom tabs and try again.
          <button type="button" onClick={() => { setReadFailed(false); setRestoreAttempt((n) => n + 1); }}>Retry opening</button>
          <button type="button" onClick={() => { setMemoryOnly(true); setReadFailed(false); setReady(true); }}>Continue without saving</button>
        </p>}
        {memoryOnly && <p className="draft-status error-line" role="alert">
          This draft is only in this tab. Leaving will lose your edits.
          {!signedIn && <a href="/signin-with-chatgpt?return_to=%2F">Sign in before choosing files</a>}
        </p>}
        {!memoryOnly && saveStatus !== "idle" && <p className={`draft-status${saveStatus === "failed" ? " error-line" : ""}`}
          role={saveStatus === "failed" ? "alert" : "status"}>
          {saveStatus === "failed" ? <>Draft not saved. Keep this tab open and check available storage.
            <button type="button" disabled={working} onClick={() => saveDraft(photos, title)}>Retry saving</button></>
            : saveStatus === "pending" ? "Saving on this device…" : "Draft saved on this device."}
        </p>}
        <div className={`dropzone${dragging ? " dragging" : ""}`}
          onDragOver={(event) => { event.preventDefault(); if (!working) setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => { event.preventDefault(); setDragging(false); void choosePhotos(event.dataTransfer.files); }}>
          <input ref={picker} type="file" accept="image/jpeg,image/png,image/webp,image/avif"
            multiple tabIndex={-1} disabled={!ready || working || photos.length >= maxPhotos}
            onChange={(event) => void choosePhotos(event.target.files)} aria-label="Choose photographs" />
          <ImagePlus size={24} strokeWidth={1.4} />
          <div><strong>{preparing ? progress : "Drop your photographs here"}</strong>
            <span>or <button type="button" disabled={!ready || working || photos.length >= maxPhotos}
              onClick={() => picker.current?.click()}>choose files</button> from your device</span></div>
          <small>JPG, PNG, WebP, AVIF</small>
        </div>

        {photos.length > 0 && <div className="draft-tools">
          <label className="title-field"><span>Exhibition title</span>
            <input value={title} placeholder={defaultTitle} maxLength={80} disabled={working}
              onChange={(event) => {
                setTitle(event.target.value);
                saveDraft(photos, event.target.value, 450);
              }} /></label>
          <p className="order-hint">Photographs hang in the order shown. Only captions you type are shared, never filenames.</p>
          <div className="photo-grid">
            {photos.map((photo, i) => (
              <article className="photo-entry" key={photo.key}>
                <div className="photo-item">
                  <img src={photo.url} alt={photo.name || `Selected photograph ${i + 1}`} loading="lazy" />
                  <span className="photo-number">{i + 1}</span>
                  <div className="photo-actions">
                    <button type="button" onClick={() => movePhoto(i, -1)} disabled={!i || working} aria-label={`Move photograph ${i + 1} earlier`}><ArrowLeft size={15} /></button>
                    <button type="button" onClick={() => movePhoto(i, 1)} disabled={i === photos.length - 1 || working} aria-label={`Move photograph ${i + 1} later`}><ArrowRight size={15} /></button>
                    <button type="button" onClick={() => removePhoto(i)} disabled={working} aria-label={`Remove photograph ${i + 1}`}><X size={15} /></button>
                  </div>
                </div>
                <input className="caption-field" aria-label={`Public caption for photograph ${i + 1} (optional)`}
                  value={photo.name} placeholder={`Photograph ${i + 1}`} maxLength={100} disabled={working}
                  onChange={(event) => {
                    const name = event.target.value;
                    updatePhotos(photos.map((item, index) => index === i ? { ...item, name } : item), 450);
                  }} />
              </article>
            ))}
          </div>
          <div className="publish-row">
            <button className="secondary-button" type="button" disabled={working} onClick={() => setPreview(true)}>Preview in 3D</button>
            <button className="primary-button" type="button" disabled={working} onClick={() => void (signedIn ? publish() : signIn())}>
              {busy ? <><LoaderCircle className="spin" size={16} />{progress || "Saving your draft"}</>
                : <>{signedIn ? "Publish gallery" : "Sign in to publish"} <ArrowRight size={16} /></>}
            </button>
          </div>
        </div>}
        {error && <p className="error-line" role="alert">{error} {!signedIn && error.startsWith("This browser couldn't save") &&
          <a href="/signin-with-chatgpt?return_to=%2F">Sign in now</a>}</p>}
        <div className="privacy-note"><Link2 size={16} /><p>Anyone with the exhibition link can visit without an account.</p></div>
      </section>
    </main>
  );
}

async function responseError(response: Response, fallback: string) {
  const result = await response.json<{ error?: string }>().catch(() => null);
  return result?.error || fallback;
}

async function prepare(file: File): Promise<DraftPhoto> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 2200 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Photograph decoding failed");
    context.fillStyle = "#f6f1e8";
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
  } finally {
    bitmap.close();
  }
  let blob = await exportImage(canvas, "image/webp", 0.88);
  if (blob.type !== "image/webp") blob = await exportImage(canvas, "image/jpeg", 0.88);
  const filename = blob.type === "image/webp" ? "photograph.webp" : "photograph.jpg";
  return { file: new File([blob], filename, { type: blob.type }), width, height, key: crypto.randomUUID() };
}

function exportImage(canvas: HTMLCanvasElement, format: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("Image conversion failed")), format, quality));
}
