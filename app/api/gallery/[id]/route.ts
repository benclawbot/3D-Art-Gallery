import { env } from "cloudflare:workers";
import { getChatGPTUser } from "../../../chatgpt-auth";
import { errorResponse, galleryId, manifestKey, ownerKey, privateHeaders, publicPhotos, type PublishedGallery } from "../../../lib/gallery-store";

export const runtime = "edge";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!galleryId(id)) return errorResponse("Gallery unavailable.", 404);
  if (!env.BUCKET) return errorResponse("Gallery storage is currently unavailable.", 503);
  const object = await env.BUCKET.get(manifestKey(id));
  if (!object) return errorResponse("Gallery unavailable.", 404);
  const { title, photos, revoked } = await object.json<PublishedGallery>();
  if (revoked) return errorResponse("Gallery unavailable.", 404);
  return Response.json({ id, title, photos: publicPhotos(id, photos) }, { headers: privateHeaders });
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const origin = request.headers.get("origin");
  if ((origin && origin !== new URL(request.url).origin) ||
      request.headers.get("sec-fetch-site") === "cross-site" ||
      request.headers.get("x-stillroom-action") !== "unpublish") {
    return errorResponse("Open Stillroom directly to unpublish.", 403);
  }
  const user = await getChatGPTUser();
  if (!user) return errorResponse("Sign in as the gallery owner.", 401);
  const { id } = await params;
  if (!galleryId(id)) return errorResponse("Gallery unavailable.", 404);
  const bucket = env.BUCKET;
  if (!bucket) return errorResponse("Gallery storage is currently unavailable.", 503);
  const key = manifestKey(id);
  const object = await bucket.get(key);
  if (!object) return errorResponse("Gallery unavailable.", 404);
  const { owner, revoked } = await object.json<PublishedGallery>();
  if (owner !== await ownerKey(user.userId)) return errorResponse("Only the owner can unpublish.", 403);
  if (!revoked) {
    // Reserve the old ID so even a delayed publish retry cannot revive the link.
    // A conditional write protects against replacing a changed manifest.
    const retired: PublishedGallery = { id, owner, revoked: true, photos: [], title: "" };
    const written = await bucket.put(key, JSON.stringify(retired), {
      onlyIf: { etagMatches: object.etag },
      httpMetadata: { contentType: "application/json" },
    });
    if (!written) return errorResponse("Gallery changed. Refresh and try again.", 409);
  }
  return new Response(null, { status: 204, headers: privateHeaders });
}
