-- development_points: "process" point type (how the app, note and flow work) and raised_by (dante / review).
alter table public.development_points drop constraint development_points_point_type_check;
alter table public.development_points add constraint development_points_point_type_check
  check (point_type = any (array['testing gap','instinct right','instinct wrong','knowledge gap','test suggested','model verdict','process']));
alter table public.development_points add column raised_by text not null default 'review' check (raised_by in ('dante','review'));
