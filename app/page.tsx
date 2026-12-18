import Image from "next/image";

import { LightSeam } from "@/components/LightSeam";
import { MeetingAnalyzer } from "@/components/MeetingAnalyzer";

export default function HomePage() {
  return (
    <div className="scene">
      <LightSeam />

      <header className="masthead">
        <div className="masthead__inner">
          <div className="brand-lockup" aria-label="PROFESSOR AI — PROF MEETING AI">
            <Image
              src="/brand/p-ai-icon-64.png"
              alt=""
              width={34}
              height={34}
              className="brand-mark"
              priority
            />
            <span className="brand-name">PROFESSOR AI</span>
            <span className="brand-slash" aria-hidden="true">
              /
            </span>
            <span className="brand-product">PROF MEETING AI</span>
          </div>
        </div>
      </header>

      <main className="shell">
        <section className="intro" aria-labelledby="page-title">
          <p className="crumbs">
            <span>PRECISION LAB</span>
            <span className="crumbs__sep" aria-hidden="true">
              /
            </span>
            <span>АНАЛИЗ ВСТРЕЧ</span>
          </p>
          <h1 id="page-title" className="page-title">
            Итоги встречи
          </h1>
          <p className="page-lead">
            Проанализируйте текст встречи и получите краткое резюме и список
            задач.
          </p>
        </section>

        <MeetingAnalyzer />
      </main>

      <footer className="site-footer">
        <div className="site-footer__inner">
          <span>PROFESSOR AI / PROF MEETING AI</span>
          <span>Текст встречи передаётся языковой модели для обработки.</span>
        </div>
      </footer>
    </div>
  );
}
