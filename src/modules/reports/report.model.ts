import mongoose, { Document, Schema, Types } from 'mongoose';

export type ReportReason =
  | 'fake'
  | 'scam'
  | 'wrong_condition'
  | 'overpriced'
  | 'prohibited'
  | 'accepted_offer_cancelled'
  | 'other';

export type ReportType = 'listing' | 'buyer_violation';

export type ReportStatus = 'open' | 'dismissed' | 'action_taken';

export interface IListingReport extends Document {
  _id: Types.ObjectId;
  reportType: ReportType;
  listingId: Types.ObjectId;
  reporterId: Types.ObjectId;
  sellerId: Types.ObjectId;
  reportedUserId?: Types.ObjectId | null;
  offerId?: Types.ObjectId | null;
  reason: ReportReason;
  details: string;
  status: ReportStatus;
  resolutionNote: string;
  reviewedBy?: Types.ObjectId | null;
  reviewedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const listingReportSchema = new Schema<IListingReport>(
  {
    reportType: {
      type: String,
      enum: ['listing', 'buyer_violation'],
      default: 'listing',
      index: true,
    },
    listingId: { type: Schema.Types.ObjectId, ref: 'Listing', required: true, index: true },
    reporterId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sellerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    reportedUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    offerId: { type: Schema.Types.ObjectId, ref: 'Offer', default: null },
    reason: {
      type: String,
      enum: [
        'fake',
        'scam',
        'wrong_condition',
        'overpriced',
        'prohibited',
        'accepted_offer_cancelled',
        'other',
      ],
      required: true,
    },
    details: { type: String, default: '', maxlength: 400, trim: true },
    status: {
      type: String,
      enum: ['open', 'dismissed', 'action_taken'],
      default: 'open',
      index: true,
    },
    resolutionNote: { type: String, default: '', maxlength: 300, trim: true },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'listingReports' },
);

export const ListingReportModel =
  mongoose.models.ListingReport || mongoose.model<IListingReport>('ListingReport', listingReportSchema);
