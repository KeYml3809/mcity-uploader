# MCity — Сервер 2 (Вспомогательный загрузчик на 4 ботах)

Отвечает за все загрузки страниц/обложек/анимаций, очередь закачки, автообновление глав каждые 3 часа, парсинг `yamiko.me`, `mangashi.org`, `mangahub.ru`, VK и Telegram.
Загружает страницы глав **пачками по 4 штуки параллельно** через 4 разных Telegram-бота.

## Переменные окружения на Render (Сервер 2)
- `DATABASE_URL` — та же строка подключения PostgreSQL (Supabase), что на Сервере 1
- `SUPABASE_URL` и `SUPABASE_SERVICE_ROLE_KEY` (или `SUPABASE_ANON_KEY`) — для синхронизации глав
- `WORKER_SECRET` — секретный ключ (такой же, как на Сервере 1)
- `TELEGRAM_STORAGE_CHAT_ID` — ID общего приватного канала (все 4 бота должны быть там админами!)
- `TELEGRAM_BOT_TOKEN` — токен Бота №1
- `TELEGRAM_BOT_TOKEN_2` — токен Бота №2
- `TELEGRAM_BOT_TOKEN_3` — токен Бота №3
- `TELEGRAM_BOT_TOKEN_4` — токен Бота №4
