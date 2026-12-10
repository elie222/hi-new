const GOOGLE_FONTS_URL =
  "https://fonts.googleapis.com/css2?family=Geist:wght@400..700&family=Geist+Mono:wght@400..600&display=swap";

export function FontLinks() {
  return (
    <>
      <link rel="preload" href="/fonts/aeonik-medium.woff" as="font" type="font/woff" crossOrigin="" />
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
      <link rel="stylesheet" href={GOOGLE_FONTS_URL} />
    </>
  );
}
