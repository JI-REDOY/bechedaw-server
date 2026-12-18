import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDatabase } from '../config/db.js';
import { initAuth } from '../modules/auth/auth.js';
import { UserModel } from '../modules/users/user.model.js';
import { CategoryModel } from '../modules/categories/category.model.js';
import { ListingModel } from '../modules/listings/listing.model.js';
import { OrderModel } from '../modules/orders/order.model.js';
import { PaymentModel } from '../modules/payments/payment.model.js';
import { ReviewModel } from '../modules/reviews/review.model.js';
import { SellerApplicationModel } from '../modules/sellerApplications/sellerApplication.model.js';

async function ensureUser(
  auth: ReturnType<typeof initAuth>,
  input: {
    name: string;
    email: string;
    password: string;
    role: 'admin' | 'seller' | 'user';
    sellerStatus: 'pending' | 'approved' | 'rejected' | null;
    profileImage: string;
    phone: string;
    address: string;
    businessName?: string;
    businessDescription?: string;
  },
) {
  let user = await UserModel.findOne({ email: input.email });

  if (!user) {
    await auth.api.signUpEmail({
      body: {
        name: input.name,
        email: input.email,
        password: input.password,
        image: input.profileImage,
      },
    });
    user = await UserModel.findOne({ email: input.email });
  }

  if (!user) {
    throw new Error(`Failed to seed user ${input.email}`);
  }

  user.role = input.role;
  user.sellerStatus = input.sellerStatus;
  user.profileImage = input.profileImage;
  user.phone = input.phone;
  user.address = input.address;
  user.businessName = input.businessName || '';
  user.businessDescription = input.businessDescription || '';
  user.isBanned = false;
  await user.save();

  return user;
}

async function seed() {
  const { db, client } = await connectDatabase();
  const auth = initAuth(db, client);

  console.log('Seeding Bechedaw.com database...');

  // 1. Seed Test Accounts for all 3 Roles (+ Pending Seller)
  const admin = await ensureUser(auth, {
    name: 'Arifur Rahman (Admin)',
    email: 'admin@bechedaw.com',
    password: 'Admin123',
    role: 'admin',
    sellerStatus: null,
    profileImage: 'https://images.unsplash.com/photo-1560250097-0b93528c311a?w=256&q=80',
    phone: '+8801711000001',
    address: 'Gulshan 2, Dhaka',
  });

  const seller1 = await ensureUser(auth, {
    name: 'Tanvir Ahmed',
    email: 'seller@bechedaw.com',
    password: 'Seller123',
    role: 'seller',
    sellerStatus: 'approved',
    profileImage: 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=256&q=80',
    phone: '+8801711000002',
    address: 'Dhanmondi 27, Dhaka',
    businessName: 'Dhaka Verified Gadgets & Living',
    businessDescription:
      'Curated pre-owned electronics, cameras, and home gear tested before listing.',
  });

  const seller2 = await ensureUser(auth, {
    name: 'Nadia Tabassum',
    email: 'nadia.seller@bechedaw.com',
    password: 'Seller123',
    role: 'seller',
    sellerStatus: 'approved',
    profileImage: 'https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?w=256&q=80',
    phone: '+8801711000005',
    address: 'Agrabad, Chattogram',
    businessName: 'Chattogram Home & Craft Studio',
    businessDescription: 'Gently used teak wood furniture, books, and home appliances.',
  });

  const pendingSeller = await ensureUser(auth, {
    name: 'Sajid Hossain',
    email: 'pending.seller@bechedaw.com',
    password: 'Seller123',
    role: 'seller',
    sellerStatus: 'pending',
    profileImage: 'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=256&q=80',
    phone: '+8801711000003',
    address: 'Uttara Sector 7, Dhaka',
    businessName: 'Uttara Optics & Audio',
    businessDescription: 'Pre-owned DSLR lenses, microphones, and studio accessories.',
  });

  const buyer = await ensureUser(auth, {
    name: 'Rakibul Hasan',
    email: 'buyer@bechedaw.com',
    password: 'Buyer123',
    role: 'user',
    sellerStatus: null,
    profileImage: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=256&q=80',
    phone: '+8801711000004',
    address: 'Mirpur 10, Dhaka',
  });

  // 2. Seed Pending Seller Application
  const existingApp = await SellerApplicationModel.findOne({ userId: pendingSeller._id });
  if (!existingApp) {
    await SellerApplicationModel.create({
      userId: pendingSeller._id,
      businessName: 'Uttara Optics & Audio',
      businessDescription: 'Pre-owned DSLR lenses, studio microphones, and audio interfaces.',
      nidOrDocument: 'https://images.unsplash.com/photo-1554224155-6726b3ff858f?w=800&q=80',
      status: 'pending',
    });
  }

  // 3. Seed 6 Core Categories
  const categoryData = [
    {
      name: 'Electronics',
      slug: 'electronics',
      description: 'Smartphones, laptops, cameras, headphones, and verified pre-owned tech.',
      image: 'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?w=800&q=80',
    },
    {
      name: 'Furniture',
      slug: 'furniture',
      description: 'Solid wood study desks, ergonomic chairs, bookshelves, and dining sets.',
      image: 'https://images.unsplash.com/photo-1555041469-a586c61ea9bc?w=800&q=80',
    },
    {
      name: 'Vehicles',
      slug: 'vehicles',
      description: 'Bicycles, scooters, helmets, and well-maintained commuter rides.',
      image: 'https://images.unsplash.com/photo-1532298229144-0ec0c57515c7?w=800&q=80',
    },
    {
      name: 'Books',
      slug: 'books',
      description: 'University textbooks, programming classics, novels, and exam prep guides.',
      image: 'https://images.unsplash.com/photo-1512820790803-83ca734da794?w=800&q=80',
    },
    {
      name: 'Fashion',
      slug: 'fashion',
      description: 'Gently worn watches, leather bags, sneakers, and vintage outerwear.',
      image: 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=800&q=80',
    },
    {
      name: 'Home Appliances',
      slug: 'home-appliances',
      description: 'Coffee makers, air purifiers, ovens, and kitchen appliances.',
      image: 'https://images.unsplash.com/photo-1517668808822-9ebb02f2a0e6?w=800&q=80',
    },
  ];

  const catMap = new Map<string, mongoose.Types.ObjectId>();
  for (const c of categoryData) {
    const doc = await CategoryModel.findOneAndUpdate(
      { slug: c.slug },
      { $setOnInsert: { ...c, isActive: true } },
      { upsert: true, new: true },
    );
    catMap.set(c.slug, doc._id);
  }

  // 4. Seed 16 Pre-Owned Listings (if empty)
  const existingListingCount = await ListingModel.countDocuments();
  let seededListings = await ListingModel.find({});

  if (existingListingCount === 0) {
    seededListings = await ListingModel.insertMany([
      {
        title: 'iPhone 13 (128GB, Midnight) — 89% Battery Health',
        description:
          'Single-owner iPhone 13 with original box, USB-C cable, and clean Face ID. No scratches on display or back glass. Used carefully for 11 months in Dhaka.',
        images: [
          'https://images.unsplash.com/photo-1632661674596-df8be070a5c5?w=900&q=80',
          'https://images.unsplash.com/photo-1592750475338-74b7b21085ab?w=900&q=80',
        ],
        price: 29000,
        previousPrice: 32500,
        categoryId: catMap.get('electronics'),
        condition: 'like-new',
        location: 'Dhanmondi, Dhaka',
        sellerId: seller1._id,
        status: 'approved',
        isFeatured: true,
        views: 512,
      },
      {
        title: 'MacBook Air M1 (8GB RAM / 256GB SSD) Space Gray',
        description:
          'Cycle count 74, original 30W charger and purchase memo available. Ideal for coding, design, and university coursework.',
        images: [
          'https://images.unsplash.com/photo-1517336714731-489689fd1ca8?w=900&q=80',
        ],
        price: 68000,
        categoryId: catMap.get('electronics'),
        condition: 'refurbished',
        location: 'Agrabad, Chattogram',
        sellerId: seller2._id,
        status: 'approved',
        isFeatured: true,
        views: 428,
      },
      {
        title: 'Solid Burma Teak Study Desk (4.5ft with Lockable Drawers)',
        description:
          'Hand-finished solid teak wood desk with smooth lacquer polish and two storage drawers. Zero termite issues, very sturdy frame.',
        images: [
          'https://images.unsplash.com/photo-1518455027359-f3f8164ba6bd?w=900&q=80',
        ],
        price: 14500,
        categoryId: catMap.get('furniture'),
        condition: 'used',
        location: 'Uttara Sector 7, Dhaka',
        sellerId: seller2._id,
        status: 'approved',
        isFeatured: true,
        views: 289,
      },
      {
        title: 'Phoenix MTB 27.5" Hydraulic Disc Mountain Bike',
        description:
          '21-speed Shimano Altus drivetrain, freshly bled hydraulic brakes, aluminum alloy frame. Serviced last week.',
        images: [
          'https://images.unsplash.com/photo-1485965120184-e220f721d03e?w=900&q=80',
        ],
        price: 16200,
        categoryId: catMap.get('vehicles'),
        condition: 'used',
        location: 'Mirpur 10, Dhaka',
        sellerId: seller1._id,
        status: 'approved',
        isFeatured: true,
        views: 341,
      },
      {
        title: 'iPhone 12 (128GB, Mint Green) — Box & Spigen Case',
        description:
          'Clean condition, 85% battery health, TrueTone and Face ID working 100%. Includes genuine Spigen case.',
        images: [
          'https://images.unsplash.com/photo-1605236453806-6ff36851218e?w=900&q=80',
        ],
        price: 25800,
        categoryId: catMap.get('electronics'),
        condition: 'like-new',
        location: 'Uttara Sector 4, Dhaka',
        sellerId: seller1._id,
        status: 'approved',
        isFeatured: false,
        views: 348,
      },
      {
        title: 'iPhone 11 (64GB, Black) — Clean Daily Driver',
        description:
          'All original parts, 82% battery, minor bezel wear from case. Tested and ready for immediate use.',
        images: [
          'https://images.unsplash.com/photo-1574944985070-8f3ebc6b79d2?w=900&q=80',
        ],
        price: 21500,
        categoryId: catMap.get('electronics'),
        condition: 'used',
        location: 'Mirpur 10, Dhaka',
        sellerId: seller1._id,
        status: 'approved',
        isFeatured: false,
        views: 214,
      },
      {
        title: 'Sony Alpha A6400 Mirrorless Camera + 16-50mm Kit Lens',
        description:
          'Shutter count under 6,200. Comes with two batteries, strap, 64GB SD card, and padded camera bag.',
        images: [
          'https://images.unsplash.com/photo-1516035069371-29a1b244cc32?w=900&q=80',
        ],
        price: 58500,
        categoryId: catMap.get('electronics'),
        condition: 'like-new',
        location: 'Banani, Dhaka',
        sellerId: seller1._id,
        status: 'approved',
        isFeatured: false,
        views: 405,
      },
      {
        title: 'Mid-Century Wooden Accent Chair (Teak + Linen Cushion)',
        description:
          'Minimalist reading chair with removable washable linen cushion. Fits modern apartments and study corners.',
        images: [
          'https://images.unsplash.com/photo-1503602642458-232111445657?w=900&q=80',
        ],
        price: 6800,
        categoryId: catMap.get('furniture'),
        condition: 'like-new',
        location: 'Banani, Dhaka',
        sellerId: seller2._id,
        status: 'approved',
        isFeatured: false,
        views: 176,
      },
      {
        title: 'Clean Code + Designing Data-Intensive Applications Bundle',
        description:
          'Hardcover & paperback software engineering classics in crisp condition with zero highlighter marks.',
        images: [
          'https://images.unsplash.com/photo-1544716278-ca5e3f4abd8c?w=900&q=80',
        ],
        price: 1850,
        categoryId: catMap.get('books'),
        condition: 'like-new',
        location: 'Nilkhet, Dhaka',
        sellerId: seller2._id,
        status: 'approved',
        isFeatured: false,
        views: 142,
      },
      {
        title: 'Seiko 5 Automatic Stainless Steel Watch (38mm)',
        description:
          'Classic mechanical timepiece with exhibition caseback, keeps accurate time, extra links included.',
        images: [
          'https://images.unsplash.com/photo-1524805444758-089113d48a6d?w=900&q=80',
        ],
        price: 11500,
        categoryId: catMap.get('fashion'),
        condition: 'like-new',
        location: 'Zindabazar, Sylhet',
        sellerId: seller1._id,
        status: 'approved',
        isFeatured: false,
        views: 263,
      },
      {
        title: 'DeLonghi Dedica Espresso Coffee Machine (15 Bar)',
        description:
          'Compact stainless steel espresso maker with milk frother wand. Descaled regularly, includes portafilter.',
        images: [
          'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=900&q=80',
        ],
        price: 19500,
        categoryId: catMap.get('home-appliances'),
        condition: 'used',
        location: 'Gulshan 1, Dhaka',
        sellerId: seller2._id,
        status: 'approved',
        isFeatured: false,
        views: 230,
      },
      {
        title: 'Sony WH-1000XM4 Wireless Noise Cancelling Headphones',
        description:
          'Original carrying case, aux cable, and fresh earpads installed. Battery lasts 25+ hours per charge.',
        images: [
          'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?w=900&q=80',
        ],
        price: 17800,
        categoryId: catMap.get('electronics'),
        condition: 'like-new',
        location: 'Mohammadpur, Dhaka',
        sellerId: seller1._id,
        status: 'approved',
        isFeatured: false,
        views: 315,
      },
      {
        title: 'iPad Air 5th Gen (M1, 64GB Wi-Fi) — Pending Review',
        description:
          'Starlight color with magnetic folio cover and screen protector. Awaiting admin moderation.',
        images: [
          'https://images.unsplash.com/photo-1544244015-0df4b3ffc6b0?w=900&q=80',
        ],
        price: 42000,
        categoryId: catMap.get('electronics'),
        condition: 'like-new',
        location: 'Bashundhara R/A, Dhaka',
        sellerId: seller1._id,
        status: 'pending',
        isFeatured: false,
        views: 12,
      },
      {
        title: 'Six-Seater Solid Teak Dining Table — Pending Review',
        description:
          'Handcrafted family dining set with tempered glass top. Awaiting admin approval.',
        images: [
          'https://images.unsplash.com/photo-1617806118233-18e1de247200?w=900&q=80',
        ],
        price: 26500,
        categoryId: catMap.get('furniture'),
        condition: 'used',
        location: 'Nasirabad, Chattogram',
        sellerId: seller2._id,
        status: 'pending',
        isFeatured: false,
        views: 8,
      },
      {
        title: 'Keychron K2 V2 Mechanical Keyboard (Brown Switches)',
        description: 'Hot-swappable wireless mechanical keyboard with Mac/Windows keycaps.',
        images: [
          'https://images.unsplash.com/photo-1587829741301-dc798b83add3?w=900&q=80',
        ],
        price: 6500,
        categoryId: catMap.get('electronics'),
        condition: 'like-new',
        location: 'Dhanmondi, Dhaka',
        sellerId: seller1._id,
        status: 'sold',
        isFeatured: false,
        views: 410,
      },
      {
        title: 'IKEA BILLY 5-Tier Bookshelf (White Oak Veneer)',
        description: 'Clean minimal bookshelf, easy disassembly for transport.',
        images: [
          'https://images.unsplash.com/photo-1594620302200-9a762244a156?w=900&q=80',
        ],
        price: 5400,
        categoryId: catMap.get('furniture'),
        condition: 'used',
        location: 'Uttara, Dhaka',
        sellerId: seller2._id,
        status: 'sold',
        isFeatured: false,
        views: 198,
      },
    ]);
  }

  // 5. Seed Sample Completed Orders, Payments, and Reviews (for Analytics + Home Testimonials)
  const existingOrders = await OrderModel.countDocuments();
  if (existingOrders === 0 && seededListings.length >= 16) {
    const sold1 = seededListings[14];
    const sold2 = seededListings[15];

    const order1 = await OrderModel.create({
      buyerId: buyer._id,
      sellerId: seller1._id,
      listingId: sold1._id,
      listingSnapshot: {
        title: sold1.title,
        image: sold1.images[0],
        price: sold1.price,
        condition: sold1.condition,
      },
      amount: sold1.price,
      status: 'delivered',
      paymentStatus: 'paid',
      shippingAddress: {
        fullName: buyer.name,
        phone: buyer.phone || '+8801711000004',
        street: 'House 14, Road 6',
        area: 'Mirpur 10',
        city: 'Dhaka',
      },
      timeline: [
        { status: 'pending', note: 'Order created by buyer', at: new Date(Date.now() - 10 * 86400000) },
        { status: 'confirmed', note: 'Payment verified via Stripe', at: new Date(Date.now() - 10 * 86400000) },
        { status: 'shipped', note: 'Dispatched via Steadfast Courier', at: new Date(Date.now() - 8 * 86400000) },
        { status: 'delivered', note: 'Confirmed received by buyer', at: new Date(Date.now() - 6 * 86400000) },
      ],
    });

    const order2 = await OrderModel.create({
      buyerId: buyer._id,
      sellerId: seller2._id,
      listingId: sold2._id,
      listingSnapshot: {
        title: sold2.title,
        image: sold2.images[0],
        price: sold2.price,
        condition: sold2.condition,
      },
      amount: sold2.price,
      status: 'delivered',
      paymentStatus: 'paid',
      shippingAddress: {
        fullName: buyer.name,
        phone: buyer.phone || '+8801711000004',
        street: 'House 14, Road 6',
        area: 'Mirpur 10',
        city: 'Dhaka',
      },
      timeline: [
        { status: 'pending', note: 'Order created by buyer', at: new Date(Date.now() - 5 * 86400000) },
        { status: 'confirmed', note: 'Payment verified via SSLCommerz', at: new Date(Date.now() - 5 * 86400000) },
        { status: 'shipped', note: 'Local van delivery dispatched', at: new Date(Date.now() - 4 * 86400000) },
        { status: 'delivered', note: 'Confirmed received by buyer', at: new Date(Date.now() - 2 * 86400000) },
      ],
    });

    await PaymentModel.insertMany([
      {
        orderId: order1._id,
        transactionId: 'BCHD-STRIPE-SEED-001',
        amount: order1.amount,
        method: 'stripe',
        status: 'paid',
        gatewayResponse: { mode: 'seed', verified: true },
      },
      {
        orderId: order2._id,
        transactionId: 'BCHD-SSLCZ-SEED-002',
        amount: order2.amount,
        method: 'sslcommerz',
        status: 'paid',
        gatewayResponse: { mode: 'seed', verified: true },
      },
    ]);

    await ReviewModel.insertMany([
      {
        orderId: order1._id,
        reviewerId: buyer._id,
        sellerId: seller1._id,
        listingId: sold1._id,
        rating: 5,
        comment:
          'Keyboard arrived in spotless condition with all accessories. Protected online checkout made buying pre-owned stress-free.',
      },
      {
        orderId: order2._id,
        reviewerId: buyer._id,
        sellerId: seller2._id,
        listingId: sold2._id,
        rating: 5,
        comment:
          'Very honest seller and smooth delivery to Mirpur. Way safer and more organized than social media buy-sell groups.',
      },
    ]);
  }

  console.log('Seed complete!');
  console.log('Test Credentials:');
  console.log(`  Admin:          ${admin.email} / Admin123`);
  console.log(`  Approved Seller:${seller1.email} / Seller123`);
  console.log(`  Pending Seller: ${pendingSeller.email} / Seller123`);
  console.log(`  Buyer (User):   ${buyer.email} / Buyer123`);

  await mongoose.disconnect();
  await client.close();
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
