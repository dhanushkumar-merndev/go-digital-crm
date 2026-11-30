-- catalog-image-finalize compares the stored object with the file the uploader declared
-- (size, type, SHA-256), the same check object-upload-finalize makes.
alter table public.vehicle_catalog_image_uploads
  add column expected_checksum text not null default ''
  check (expected_checksum = '' or char_length(expected_checksum) = 44);
alter table public.vehicle_catalog_image_uploads alter column expected_checksum drop default;
