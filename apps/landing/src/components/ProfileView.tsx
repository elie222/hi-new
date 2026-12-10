import { useEffect, useState } from "react";
import { BotCard, defaultColorFor, isBotColor, shareOnXUrl, XIcon, type BotColor } from "@hi-new/ui";
import { readClaim } from "../lib/claim";

type EmbeddedProfile = {
  name: string;
  color: string | null;
  signedIn?: boolean;
};

function readEmbeddedProfile(): EmbeddedProfile | null {
  if (typeof document === "undefined") return null;
  const el = document.getElementById("hi-profile-data");
  if (!el?.textContent) return null;
  try {
    const parsed = JSON.parse(el.textContent) as Partial<EmbeddedProfile>;
    if (typeof parsed.name === "string" && parsed.name) {
      return {
        name: parsed.name,
        color: typeof parsed.color === "string" ? parsed.color : null,
        signedIn: typeof parsed.signedIn === "boolean" ? parsed.signedIn : undefined,
      };
    }
  } catch {}
  return null;
}

export default function ProfileView() {
  const [profile, setProfile] = useState<{ name: string; color: BotColor; isOwn: boolean; hasClaim: boolean } | null>(() => {
    const embedded = readEmbeddedProfile();
    if (!embedded) return null;
    const hasClaim = readClaim()?.name === embedded.name;
    return {
      name: embedded.name,
      color: isBotColor(embedded.color) ? embedded.color : defaultColorFor(embedded.name),
      isOwn: hasClaim,
      hasClaim,
    };
  });

  useEffect(() => {
    const embedded = readEmbeddedProfile();
    const name = embedded?.name ?? location.pathname.match(/^\/([a-z0-9][a-z0-9_-]*)\/?$/i)?.[1]?.toLowerCase();
    if (!name) return void location.replace("/");
    const hasClaim = readClaim()?.name === name;

    // When the Worker injected the profile data and the visitor has no owner
    // cookie (or already owns the tab's claim), no extra network calls are needed.
    if (embedded && (hasClaim || embedded.signedIn === false)) return;

    (async () => {
      try {
        const [res, ownerRes] = await Promise.all([
          embedded ? Promise.resolve(null) : fetch("/api/handles/" + encodeURIComponent(name), { cache: "no-store" }),
          hasClaim || embedded?.signedIn === false
            ? Promise.resolve(null)
            : fetch("/api/owner/session?handle=" + encodeURIComponent(name), { cache: "no-store" }).catch(() => null),
        ]);
        if (res && res.status !== 200) return void location.replace("/");
        const data = res ? await res.json() : embedded;
        const owner = ownerRes?.ok ? await ownerRes.json() : null;
        setProfile({
          name,
          color: isBotColor(data?.color) ? data.color : defaultColorFor(name),
          isOwn: hasClaim || owner?.owns_handle === true,
          hasClaim,
        });
      } catch {
        if (!embedded) location.replace("/");
      }
    })();
  }, []);

  if (!profile) return null;
  const { name } = profile;

  return (
    <main className="welcome">
      <BotCard name={name} color={profile.color} />
      <div className="claim-actions profile-own-actions">
        {profile.hasClaim ? (
          <a className="btn" href={`/${name}/setup`}>Set up your bot</a>
        ) : profile.isOwn ? (
          <a className="btn" href="/owner">Manage your bot</a>
        ) : (
          <a className="btn" href={`/?ref=${name}`}>Get your own name</a>
        )}
        {profile.isOwn && (
          <a className="btn btn-secondary x-btn" href={shareOnXUrl(name)} target="_blank" rel="noopener">
            <XIcon /> Share
          </a>
        )}
      </div>
    </main>
  );
}
