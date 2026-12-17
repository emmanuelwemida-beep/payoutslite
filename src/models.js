const mongoose = require('mongoose');

const { Schema, model } = mongoose;
const ObjectId = Schema.Types.ObjectId;

const Creator = model(
  'Creator',
  new Schema(
    {
      name: { type: String, required: true, trim: true },
      email: { type: String, required: true, unique: true, lowercase: true },
      trolleyRecipientId: { type: String, default: null },
    },
    { timestamps: true }
  )
);

// Each earning moves: unpaid -> in_payout -> paid, or back to unpaid if a payout fails.
// An unpaid earning becomes payable once `availableAt` has passed (the refund window).
const earningSchema = new Schema(
  {
    creator: { type: ObjectId, ref: 'Creator', required: true, index: true },
    externalId: { type: String, required: true, unique: true }, // your sale/order id: recording twice is safe
    amount: { type: Number, required: true, min: 1 }, // cents
    currency: { type: String, required: true },
    source: { type: String, default: 'sale' },
    status: { type: String, enum: ['unpaid', 'in_payout', 'paid'], default: 'unpaid', index: true },
    availableAt: { type: Date, required: true },
    payout: { type: ObjectId, ref: 'Payout', default: null, index: true },
  },
  { timestamps: true }
);
const Earning = model('Earning', earningSchema);

const Payout = model(
  'Payout',
  new Schema(
    {
      creator: { type: ObjectId, ref: 'Creator', required: true, index: true },
      amount: { type: Number, required: true },
      currency: { type: String, required: true },
      earnings: { type: Number, required: true },
      status: { type: String, enum: ['processing', 'paid', 'failed'], default: 'processing', index: true },
      trolleyBatchId: { type: String, default: null },
      trolleyPaymentId: { type: String, default: null, index: true },
      batchStartedAt: { type: Date, default: null }, // null until Trolley confirms the batch started
      failureReason: { type: String, default: null },
      paidAt: { type: Date, default: null },
    },
    { timestamps: true }
  )
);

module.exports = { Creator, Earning, Payout };
