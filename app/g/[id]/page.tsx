/* eslint @next/next/no-html-link-for-pages: "off" -- Use document navigation for the hosted gallery. */

import { env } from "cloudflare:workers";
import type { Metadata } from "next";
import ExhibitionView from "../../exhibition";
import { sampleExhibition } from "../../lib/exhibition";
import { getChatGPTUser, chatGPTSignInPath } from "../../chatgpt-auth";
import { galleryId, manifestKey, ownerKey, publicPhotos, type PublishedGallery } from "../../lib/gallery-store";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "A Stillroom gallery",
  robots: { index: false, follow: false, noarchive: true },
  referrer: "no-referrer",
};

export default async function SharedGallery({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (id === "demo") return <ExhibitionView gallery={sampleExhibition} />;
  const object = galleryId(id) ? await env.BUCKET?.get(manifestKey(id)) : null;
  const gallery = await object?.json<PublishedGallery>();
  if (!gallery || gallery.revoked) return <main className="missing-gallery"><h1>Gallery unavailable</h1><p>Check the exhibition link and try again.</p><a href="/">Return to Stillroom</a></main>;

  const user = await getChatGPTUser();
  const isOwner = !!user && await ownerKey(user.userId) === gallery.owner;
  return <ExhibitionView gallery={{ id, title: gallery.title, photos: publicPhotos(id, gallery.photos) }}
    isOwner={isOwner} signInUrl={!user ? chatGPTSignInPath(`/g/${id}`) : undefined} />;
}
