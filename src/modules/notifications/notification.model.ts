import mongoose, { Document, Schema, Types } from 'mongoose';

export type NotificationType =
  | 'listing_approved'
  | 'listing_rejected'
  | 'seller_approved'
  | 'seller_rejected'
  | 'order_placed'
  | 'payment_success'
  | 'order_status'
  | 'price_drop'
  | 'new_message'
  | 'offer_received'
  | 'offer_accepted'
  | 'offer_countered'
  | 'offer_declined'
  | 'listing_reported'
  | 'buyer_violation'
  | 'violation_warning'
  | 'new_follower'
  | 'new_listing_from_followed'
  | 'system';

export interface INotification extends Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  type: NotificationType;
  title: string;
  message: string;
  link?: string;
  isRead: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: {
      type: String,
      enum: [
        'listing_approved',
        'listing_rejected',
        'seller_approved',
        'seller_rejected',
        'order_placed',
        'payment_success',
        'order_status',
        'price_drop',
        'new_message',
        'offer_received',
        'offer_accepted',
        'offer_countered',
        'offer_declined',
        'listing_reported',
        'buyer_violation',
        'violation_warning',
        'new_follower',
        'new_listing_from_followed',
        'system',
      ],
      required: true,
    },
    title: { type: String, required: true },
    message: { type: String, required: true },
    link: { type: String, default: '' },
    isRead: { type: Boolean, default: false, index: true },
  },
  { timestamps: true, collection: 'notifications' },
);

export const NotificationModel =
  mongoose.models.Notification ||
  mongoose.model<INotification>('Notification', notificationSchema);
