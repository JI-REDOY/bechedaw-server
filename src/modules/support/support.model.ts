import mongoose, { Document, Schema, Types } from 'mongoose';

export type SupportTopic = 'order' | 'seller' | 'refund' | 'general';
export type SupportStatus = 'open' | 'in_progress' | 'resolved';

export interface ISupportReply {
  sender: 'admin' | 'user';
  senderName: string;
  text: string;
  at: Date;
}

export interface IContactMessage extends Document {
  _id: Types.ObjectId;
  userId?: Types.ObjectId | null;
  name: string;
  email: string;
  topic: SupportTopic;
  subject: string;
  message: string;
  status: SupportStatus;
  adminReply?: string;
  replies: ISupportReply[];
  repliedBy?: Types.ObjectId | null;
  repliedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const supportReplySchema = new Schema<ISupportReply>(
  {
    sender: { type: String, enum: ['admin', 'user'], required: true },
    senderName: { type: String, required: true, trim: true, maxlength: 100 },
    text: { type: String, required: true, trim: true, maxlength: 3000 },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

const contactMessageSchema = new Schema<IContactMessage>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 160 },
    topic: {
      type: String,
      enum: ['order', 'seller', 'refund', 'general'],
      default: 'general',
      index: true,
    },
    subject: { type: String, trim: true, maxlength: 160, default: '' },
    message: { type: String, required: true, trim: true, maxlength: 3000 },
    status: {
      type: String,
      enum: ['open', 'in_progress', 'resolved'],
      default: 'open',
      index: true,
    },
    adminReply: { type: String, trim: true, maxlength: 3000, default: '' },
    replies: { type: [supportReplySchema], default: [] },
    repliedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    repliedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'contactMessages' },
);

contactMessageSchema.index({ createdAt: -1 });

export const ContactMessageModel =
  mongoose.models.ContactMessage ||
  mongoose.model<IContactMessage>('ContactMessage', contactMessageSchema);

export interface INewsletterSubscriber extends Document {
  _id: Types.ObjectId;
  email: string;
  createdAt: Date;
  updatedAt: Date;
}

const newsletterSchema = new Schema<INewsletterSubscriber>(
  {
    email: { type: String, required: true, unique: true, trim: true, lowercase: true, maxlength: 160 },
  },
  { timestamps: true, collection: 'newsletterSubscribers' },
);

export const NewsletterSubscriberModel =
  mongoose.models.NewsletterSubscriber ||
  mongoose.model<INewsletterSubscriber>('NewsletterSubscriber', newsletterSchema);
