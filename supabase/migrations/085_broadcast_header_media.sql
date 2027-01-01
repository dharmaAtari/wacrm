-- The header image, video or document chosen for a broadcast, so that a
-- resume or retry sends the same file as the first pass. Null means the
-- template's stored media.
--
-- Written by the browser under the existing broadcasts policies and grants,
-- so the server checks who owns the file before it signs a link to it.
ALTER TABLE public.broadcasts ADD COLUMN IF NOT EXISTS header_media_url text;
