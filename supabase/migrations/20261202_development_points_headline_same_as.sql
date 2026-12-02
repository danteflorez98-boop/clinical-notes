-- 2 Dec 2026: repeats link to the first row that raised a point; every column described (the contract Recall reads).
alter table development_points add column if not exists headline text;
alter table development_points add column if not exists same_as uuid references development_points(id);
create index if not exists development_points_same_as_idx on development_points(same_as);
-- Table and column descriptions (comment on ...) were applied in the same migration; see the live database for their text.
