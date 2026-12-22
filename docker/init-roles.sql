-- Synthetic local passwords only; production roles are provisioned separately.
CREATE ROLE orders_app LOGIN PASSWORD 'local_orders_demo';
CREATE ROLE receiver_app LOGIN PASSWORD 'local_receiver_demo';
