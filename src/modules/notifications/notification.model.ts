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
