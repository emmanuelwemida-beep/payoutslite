require('dotenv').config({ quiet: true });

module.exports = {
  port: Number(process.env.PORT) || 4600,
  mongoUri: process.env.MONGODB_URI,
  apiKey: process.env.PLATFORM_API_KEY || (process.env.NODE_ENV === 'test' ? 'test-platform-key' : ''),
  holdDays: Number(process.env.HOLD_DAYS ?? 7), // earnings wait this long before they can be paid (refund window)
  minimumPayout: Number(process.env.MINIMUM_PAYOUT) || 1000, // cents: $10
  currency: process.env.PAYOUT_CURRENCY || 'USD',
  trolley: {
    accessKey: process.env.TROLLEY_ACCESS_KEY || '',
    secretKey: process.env.TROLLEY_SECRET_KEY || '',
    webhookSecret: process.env.TROLLEY_WEBHOOK_SECRET || '',
    baseUrl: process.env.TROLLEY_API_URL || 'https://api.trolley.com',
    widgetUrl: process.env.TROLLEY_WIDGET_URL || 'https://widget.trolley.com',
  },
};
