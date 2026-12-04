-- Brand look in the phone app. The looks are built into the app (fixed, not
-- edited in admin); this column only says which one a brand uses. Unknown or
-- null values fall back to the ASAH look.
alter table public.brands
  add column if not exists theme text
  check (theme is null or theme ~ '^[a-z0-9_]{1,30}$');

comment on column public.brands.theme is
  'Phone app look: yume, bandar_nelayan... (built into the app; null = ASAH). Set by migration, not in admin.';

update public.brands set theme = 'yume' where name = 'YUME' and theme is null;
update public.brands set theme = 'bandar_nelayan' where name = 'Bandar Nelayan' and theme is null;
