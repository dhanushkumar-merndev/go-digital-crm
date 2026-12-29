-- "Late" on one dealership's bills is counted by the Indian day, like the list.
alter function public.get_platform_billing_detail(uuid) set timezone to 'Asia/Kolkata';
