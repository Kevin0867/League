// Renders a message's photo/video attachment. Server-safe (no client hooks).
// A VIDEO shows an inline player with controls; anything else renders as an
// image. Used in DM threads, the coaches' lounge, and team announcements.
export function Attachment({ url, type }: { url?: string | null; type?: string | null }) {
  if (!url) return null;
  if (type === "VIDEO") {
    return <video src={url} controls preload="metadata" className="mt-2 max-h-96 w-full max-w-md rounded-lg ring-1 ring-slate-200" />;
  }
  if (type === "PDF") {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex w-fit items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100">
        📄 Download PDF
      </a>
    );
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="mt-2 block w-fit">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={url} alt="attachment" className="max-h-96 max-w-md rounded-lg ring-1 ring-slate-200" />
    </a>
  );
}
