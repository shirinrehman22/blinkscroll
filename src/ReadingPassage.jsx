import { useMemo } from "react";
import { parseReadingText } from "./readingText.js";

export default function ReadingPassage({ source, onRetry, showTitle = false }) {
  const paragraphs = useMemo(() => source.status === "ready" ? parseReadingText(source.text) : [],
    [source.status, source.text]);

  return (
    <article>
      {showTitle && <header className="chapter-heading">
        <h3>Alice's Adventures in Wonderland — Chapter I: Down the Rabbit-Hole</h3>
        <p className="chapter-author">Lewis Carroll</p>
      </header>}
      {source.status === "loading" && <p className="reading-message" role="status">Loading chapter…</p>}
      {source.status === "error" && <div className="reading-message" role="alert">
        <p>The chapter could not be loaded from this app. Check the local reading file, then try again.</p>
        <button onClick={onRetry}>Retry loading chapter</button>
      </div>}
      {source.status === "ready" && paragraphs.map((paragraph, index) => (
        <p key={index} className={index === 0 ? "chapter-kicker" : undefined}>{paragraph}</p>
      ))}
    </article>
  );
}
