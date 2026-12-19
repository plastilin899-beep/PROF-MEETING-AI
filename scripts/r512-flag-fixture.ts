// R5.12: генерирует reviewFlags для мок-ответа скриншотов (реальный прогон детектора).
import { buildReviewFlags } from "../lib/review-text";

const tasks = [
  {
    title: "Выгрузить базу клиентов из старой CRM",
    description: "Базу обещали выгрузить до конца недели — от неё зависит сверка.",
    requirements: ["Полный список клиентов с историей покупок"],
    assignee: null,
    deadline: null,
  },
  {
    title: "Проверить целостность данных клиентов",
    description: "Мария проверит целостность справочников после выгрузки базы.",
    requirements: [],
    assignee: "Мария",
    deadline: null,
  },
  {
    title: "Обновить документацию по экспорту",
    description: "Актуализировать раздел про формат выгрузки в клиентской базе знаний.",
    requirements: [],
    assignee: "Борис",
    deadline: "до пятницы",
  },
];

const transcript =
  "Синк по переезду CRM. Старую базу клиентов обещали выгрузить до конца недели — " +
  "Мария проверит целостность справочников после выгрузки базы. Борис обновит документацию по экспорту до пятницы.";

console.log(JSON.stringify(buildReviewFlags(tasks, transcript), null, 2));
