/**
 * Email alert-channel config (skynet.alert_channels.config for type 'email').
 * Shared by the channels API (save-time validation) and the email driver
 * (delivery-time validation) so the two can never drift (#1160).
 */
import { z } from 'zod';

export const EmailConfigSchema = z.object({
  smtpHost: z.string().min(1),
  smtpPort: z.number().int().min(1).max(65535),
  username: z.string().min(1),
  password: z.string().min(1),
  fromAddress: z.string().email(),
  toAddresses: z.array(z.string().email()).min(1),
  useTls: z.boolean().default(true),
});

export type EmailConfig = z.infer<typeof EmailConfigSchema>;
