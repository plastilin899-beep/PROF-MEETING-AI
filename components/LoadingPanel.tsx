import { SpinnerIcon } from "./Icons";

export function LoadingPanel() {
  return (
    <section
      className="result-panel loading-panel"
      role="status"
      aria-live="polite"
      aria-label="Идёт обработка встречи"
    >
      <span className="scan-line" aria-hidden="true" />
      <div className="loading-head">
        <SpinnerIcon className="spinner spinner--large" />
        <div>
          <p className="loading-title">Собираем итоги встречи…</p>
          <p className="loading-text">
            Выделяем договорённости и поручения. Обычно это занимает несколько
            секунд.
          </p>
        </div>
      </div>
      <div className="skeleton-grid" aria-hidden="true">
        <div className="skeleton-col">
          <span className="skeleton skeleton--label" />
          <span className="skeleton skeleton--wide" />
          <span className="skeleton skeleton--medium" />
          <span className="skeleton skeleton--short" />
        </div>
        <div className="skeleton-col skeleton-col--tasks">
          <span className="skeleton skeleton--label" />
          <span className="skeleton skeleton--row" />
          <span className="skeleton skeleton--row" />
          <span className="skeleton skeleton--row skeleton--row-short" />
        </div>
      </div>
    </section>
  );
}
