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
        <div>
          <p className="loading-title">Собираем итоги встречи…</p>
          <p className="loading-text">
            Выделяем договорённости и поручения. Обычно это занимает несколько
            секунд.
          </p>
        </div>
        <span className="pulse-dots" aria-hidden="true">
          <span className="pulse-dot" />
          <span className="pulse-dot" />
          <span className="pulse-dot" />
        </span>
      </div>
    </section>
  );
}
