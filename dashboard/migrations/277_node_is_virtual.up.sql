-- 277: VM / bare-metal flag reported by the agent (#1155). NULL = not reported.
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS is_virtual BOOLEAN;
