import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';
import Stripe from 'stripe';

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

const app = express();
const port = process.env.PORT || 5000;

app.use(express.json());
app.use(cors());

const client = new MongoClient(
  `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASSWORD}@cluster0.vyznij5.mongodb.net/`
);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log('You successfully connected to MongoDB!');
    return client;
  } catch (err) {
    console.dir(err);
    throw err;
  }
}

const connectedClient = await connectToMongoDB();
const database = connectedClient.db('hireloopdb');
const users = database.collection('user');
const sessions = database.collection('session');
const jobs = database.collection('jobs');
const applications = database.collection('applications');
const payments = database.collection('payments');
const companies = database.collection('companies');
const savedJobs = database.collection('savedJobs');

const ROLES = ['seeker', 'recruiter', 'admin'];
const PLANS = {
  starter: { label: 'Starter', price: 0, activeJobs: 3, applicationsPerMonth: 3, savedJobs: 10 },
  growth: { label: 'Growth', price: 17, activeJobs: 10, applicationsPerMonth: 30, savedJobs: Infinity },
  premium: { label: 'Premium', price: 99, activeJobs: 50, applicationsPerMonth: Infinity, savedJobs: Infinity },
};
const APPLICATION_STATUSES = ['applied', 'review', 'interview', 'shortlisted', 'rejected', 'offered'];

const asId = (id) => (ObjectId.isValid(String(id)) ? new ObjectId(String(id)) : String(id));
const byId = (id) => ({ _id: asId(id) });
const idString = (value) => (value == null ? undefined : String(value));

const clean = (doc) => {
  if (!doc) return null;
  const result = { ...doc };
  result._id = idString(result._id);
  for (const key of ['recruiterId', 'userId', 'companyId', 'jobId']) {
    if (result[key] != null) result[key] = idString(result[key]);
  }
  return result;
};

const cleanMany = (docs) => docs.map(clean);

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error('API error:', err);
    res.status(500).send({ message: err instanceof Error ? err.message : 'Internal server error' });
  }
};

const userPlan = (user) => {
  if (user.plan && PLANS[user.plan]) return user.plan;
  return user.premium ? 'premium' : 'starter';
};

const monthStart = () => {
  const date = new Date();
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
};

const pick = (body, keys) =>
  keys.reduce((acc, key) => {
    if (body[key] !== undefined) acc[key] = body[key];
    return acc;
  }, {});

app.get('/', (req, res) => res.send('hire loop is looping'));

const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).send({ message: 'Unauthorized' });
  }

  const token = authHeader.split(' ')[1];
  if (!token) return res.status(401).send({ message: 'Unauthorized' });

  const session = await sessions.findOne({ token });
  if (!session) return res.status(401).send({ message: 'Unauthorized' });

  const user = await users.findOne(byId(session.userId));
  if (!user) return res.status(401).send({ message: 'Unauthorized' });
  if (user.banned) return res.status(403).send({ message: 'Account suspended' });

  req.user = user;
  req.token = token;
  next();
};

const verifyRole = (role) => (req, res, next) => {
  if (req.user.role !== role) return res.status(403).send({ message: 'Forbidden' });
  next();
};

const verifySeeker = verifyRole('seeker');
const verifyRecruiter = verifyRole('recruiter');
const verifyAdmin = verifyRole('admin');

const isAdmin = (user) => user.role === 'admin';
const ownsJob = async (user, job) =>
  isAdmin(user) || (job && idString(job.recruiterId) === idString(user._id));

/* ---------------------------------------------------------------- users -- */

app.get('/users', verifyToken, verifyAdmin, handle(async (req, res) => {
  res.send(cleanMany(await users.find({}).toArray()));
}));

app.get('/users/me', verifyToken, handle(async (req, res) => {
  res.send(clean(req.user));
}));

app.get('/users/me/plan', verifyToken, handle(async (req, res) => {
  const plan = userPlan(req.user);
  res.send({ plan, premium: plan !== 'starter' });
}));

app.patch('/users/me', verifyToken, handle(async (req, res) => {
  const allowed = pick(req.body || {}, ['name', 'image', 'headline', 'bio', 'skills', 'resumeUrl', 'location']);
  await users.updateOne(byId(req.user._id), { $set: allowed });
  res.send({ success: true });
}));

app.get('/users/:id/plan', verifyToken, handle(async (req, res) => {
  if (idString(req.params.id) !== idString(req.user._id) && !isAdmin(req.user)) {
    return res.status(403).send({ message: 'Forbidden' });
  }
  const user = await users.findOne(byId(req.params.id));
  if (!user) return res.status(404).send({ message: 'User not found' });
  const plan = userPlan(user);
  res.send({ plan, premium: plan !== 'starter' });
}));

app.get('/users/:id/premium', verifyToken, handle(async (req, res) => {
  if (idString(req.params.id) !== idString(req.user._id) && !isAdmin(req.user)) {
    return res.status(403).send({ message: 'Forbidden' });
  }
  const user = await users.findOne(byId(req.params.id), { projection: { premium: 1, plan: 1 } });
  if (!user) return res.status(404).send({ message: 'User not found' });
  const plan = userPlan(user);
  res.send({ premium: plan !== 'starter', plan });
}));

app.patch('/users/:id/role', verifyToken, verifyAdmin, handle(async (req, res) => {
  const role = req.body?.role;
  if (!ROLES.includes(role)) return res.status(400).send({ message: 'Invalid role' });
  const result = await users.updateOne(byId(req.params.id), { $set: { role } });
  res.send(result);
}));

app.patch('/users/:id/status', verifyToken, verifyAdmin, handle(async (req, res) => {
  const banned = Boolean(req.body?.banned);
  const result = await users.updateOne(byId(req.params.id), { $set: { banned } });
  if (banned) {
    await sessions.deleteMany({ userId: String(req.params.id) });
  }
  res.send(result);
}));

app.delete('/users/:id', verifyToken, verifyAdmin, handle(async (req, res) => {
  const userId = String(req.params.id);
  if (userId === idString(req.user._id)) {
    return res.status(400).send({ message: 'You cannot delete your own admin account' });
  }

  const result = await users.deleteOne(byId(userId));
  if (!result.deletedCount) return res.status(404).send({ message: 'User not found' });

  await sessions.deleteMany({ userId });
  await savedJobs.deleteMany({ userId });
  await applications.deleteMany({ userId });
  res.send(result);
}));

/* ------------------------------------------------------------ companies -- */

app.get('/companies', handle(async (req, res) => {
  const query = { status: 'approved' };
  if (req.query.industry) query.industry = req.query.industry;
  const docs = await companies.find(query).toArray();
  res.send(cleanMany(docs));
}));

app.get('/companies/admin/all', verifyToken, verifyAdmin, handle(async (req, res) => {
  res.send(cleanMany(await companies.find({}).toArray()));
}));

app.get('/companies/mine', verifyToken, verifyRecruiter, handle(async (req, res) => {
  const doc = await companies.findOne({ recruiterId: String(req.user._id) });
  res.send(clean(doc));
}));

app.get('/companies/:id', handle(async (req, res) => {
  const doc = await companies.findOne(byId(req.params.id));
  const admin = Boolean(req.user && isAdmin(req.user));
  if (!doc || (doc.status !== 'approved' && !admin)) {
    return res.status(404).send({ message: 'Company not found' });
  }
  res.send(clean(doc));
}));

app.post('/companies', verifyToken, verifyRecruiter, handle(async (req, res) => {
  const existing = await companies.findOne({ recruiterId: String(req.user._id) });
  if (existing) return res.status(409).send({ message: 'A company is already registered for this account' });

  const fields = pick(req.body || {}, ['name', 'industry', 'website', 'location', 'employeeCount', 'description', 'logoUrl']);
  if (!fields.name || !fields.industry) {
    return res.status(400).send({ message: 'Company name and industry are required' });
  }
  const doc = {
    ...fields,
    recruiterId: String(req.user._id),
    recruiterEmail: req.user.email,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  const result = await companies.insertOne(doc);
  res.send({ ...result, insertedId: idString(result.insertedId) });
}));

app.patch('/companies/:id', verifyToken, handle(async (req, res) => {
  const doc = await companies.findOne(byId(req.params.id));
  if (!doc) return res.status(404).send({ message: 'Company not found' });
  if (!isAdmin(req.user) && idString(doc.recruiterId) !== idString(req.user._id)) {
    return res.status(403).send({ message: 'Forbidden' });
  }
  const allowed = pick(req.body || {}, ['name', 'industry', 'website', 'location', 'employeeCount', 'description', 'logoUrl']);
  await companies.updateOne(byId(req.params.id), { $set: allowed });
  res.send({ modifiedCount: 1 });
}));

app.patch('/companies/:id/status', verifyToken, verifyAdmin, handle(async (req, res) => {
  const status = req.body?.status;
  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).send({ message: 'Invalid company status' });
  }
  const result = await companies.updateOne(byId(req.params.id), { $set: { status } });
  res.send(result);
}));

/* ----------------------------------------------------------------- jobs -- */

app.get('/jobs', handle(async (req, res) => {
  const query = {};

  if (req.query.jobType) query.jobType = req.query.jobType;
  if (req.query.isRemote !== undefined) query.isRemote = req.query.isRemote === 'true';
  if (req.query.category) query.category = req.query.category;
  if (req.query.recruiterId) query.recruiterId = req.query.recruiterId;
  if (req.query.status && req.query.status !== 'all') query.status = req.query.status;
  else query.status = 'active';

  if (req.query.search) {
    const escaped = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [
      { title: { $regex: escaped, $options: 'i' } },
      { companyName: { $regex: escaped, $options: 'i' } },
      { responsibilities: { $regex: escaped, $options: 'i' } },
      { requirements: { $regex: escaped, $options: 'i' } },
    ];
  }

  res.send(cleanMany(await jobs.find(query).toArray()));
}));

app.get('/jobs/admin/all', verifyToken, verifyAdmin, handle(async (req, res) => {
  const docs = await jobs.find({}).sort({ createdAt: -1 }).toArray();
  res.send(cleanMany(docs));
}));

app.get('/jobs/mine', verifyToken, verifyRecruiter, handle(async (req, res) => {
  const docs = await jobs.find({ recruiterId: String(req.user._id) }).toArray();
  res.send(cleanMany(docs));
}));

app.get('/jobs/:id', handle(async (req, res) => {
  const doc = await jobs.findOne(byId(req.params.id));
  if (!doc) return res.status(404).send({ message: 'Job not found' });
  res.send(clean(doc));
}));

app.post('/jobs', verifyToken, verifyRecruiter, handle(async (req, res) => {
  const company = await companies.findOne({ recruiterId: String(req.user._id) });
  if (!company || company.status !== 'approved') {
    return res.status(403).send({ message: 'Register and get an approved company before posting jobs' });
  }

  const plan = userPlan(req.user);
  const activeCount = await jobs.countDocuments({ recruiterId: String(req.user._id), status: 'active' });
  if (activeCount >= PLANS[plan].activeJobs) {
    return res.status(403).send({ message: `Your ${PLANS[plan].label} plan allows ${PLANS[plan].activeJobs} active jobs` });
  }

  const fields = pick(req.body || {}, [
    'title', 'category', 'jobType', 'isRemote', 'location', 'deadline',
    'minSalary', 'maxSalary', 'salaryFrequency', 'responsibilities', 'requirements', 'benefits',
  ]);
  if (!fields.title || !fields.category || !fields.jobType) {
    return res.status(400).send({ message: 'Title, category and job type are required' });
  }

  const doc = {
    ...fields,
    companyId: idString(company._id),
    companyName: company.name,
    recruiterId: String(req.user._id),
    applicants: 0,
    status: 'active',
    posted: 'Just now',
    createdAt: new Date().toISOString(),
  };
  const result = await jobs.insertOne(doc);
  res.send({ ...result, insertedId: idString(result.insertedId) });
}));

app.patch('/jobs/:id', verifyToken, handle(async (req, res) => {
  const doc = await jobs.findOne(byId(req.params.id));
  if (!doc) return res.status(404).send({ message: 'Job not found' });
  if (!(await ownsJob(req.user, doc))) return res.status(403).send({ message: 'Forbidden' });

  const allowed = pick(req.body || {}, [
    'title', 'category', 'jobType', 'isRemote', 'location', 'deadline',
    'minSalary', 'maxSalary', 'salaryFrequency', 'responsibilities', 'requirements', 'benefits', 'status',
  ]);
  if (allowed.status && !['active', 'closed', 'draft', 'expired'].includes(allowed.status)) {
    return res.status(400).send({ message: 'Invalid job status' });
  }
  if (allowed.status === 'active') {
    const plan = userPlan(req.user);
    const activeCount = await jobs.countDocuments({
      recruiterId: idString(doc.recruiterId),
      status: 'active',
      _id: { $ne: asId(req.params.id) },
    });
    if (activeCount >= PLANS[plan].activeJobs) {
      return res.status(403).send({ message: `Your ${PLANS[plan].label} plan allows ${PLANS[plan].activeJobs} active jobs` });
    }
  }

  await jobs.updateOne(byId(req.params.id), { $set: allowed });
  res.send({ modifiedCount: 1 });
}));

app.delete('/jobs/:id', verifyToken, handle(async (req, res) => {
  const doc = await jobs.findOne(byId(req.params.id));
  if (!doc) return res.status(404).send({ message: 'Job not found' });
  if (!(await ownsJob(req.user, doc))) return res.status(403).send({ message: 'Forbidden' });
  const result = await jobs.deleteOne(byId(req.params.id));
  await applications.deleteMany({ jobId: idString(req.params.id) });
  await savedJobs.deleteMany({ jobId: idString(req.params.id) });
  res.send(result);
}));

/* ---------------------------------------------------------- applications -- */

app.get('/applications/count', verifyToken, handle(async (req, res) => {
  const requested = req.query.userId || req.query.applicantId;
  if (requested && idString(requested) !== idString(req.user._id) && !isAdmin(req.user)) {
    return res.status(403).send({ message: 'Forbidden' });
  }
  const query = {};
  if (requested) query.userId = idString(requested);
  else query.userId = idString(req.user._id);
  if (req.query.month === 'true') query.appliedAt = { $gte: monthStart().toISOString() };
  const count = await applications.countDocuments(query);
  res.send({ count });
}));

app.get('/applications', verifyToken, handle(async (req, res) => {
  const query = {};
  const requested = req.query.userId || req.query.applicantId;

  if (requested) {
    if (idString(requested) !== idString(req.user._id) && !isAdmin(req.user)) {
      return res.status(403).send({ message: 'Forbidden' });
    }
    query.userId = idString(requested);
  } else if (req.user.role === 'seeker') {
    query.userId = idString(req.user._id);
  } else if (req.user.role === 'recruiter') {
    const owned = await jobs.find({ recruiterId: String(req.user._id) }, { projection: { _id: 1 } }).toArray();
    query.jobId = { $in: owned.map((job) => idString(job._id)) };
  }

  if (req.query.jobId) {
    const job = await jobs.findOne(byId(req.query.jobId));
    if (!(await ownsJob(req.user, job))) return res.status(403).send({ message: 'Forbidden' });
    query.jobId = idString(req.query.jobId);
  }

  res.send(cleanMany(await applications.find(query).toArray()));
}));

app.post('/applications', verifyToken, verifySeeker, handle(async (req, res) => {
  const job = await jobs.findOne(byId(req.body?.jobId));
  if (!job) return res.status(404).send({ message: 'Job not found' });
  if (job.status !== 'active') return res.status(400).send({ message: 'This job is no longer accepting applications' });

  const duplicate = await applications.findOne({ jobId: idString(job._id), userId: String(req.user._id) });
  if (duplicate) return res.status(409).send({ message: 'You have already applied for this job' });

  const plan = userPlan(req.user);
  const monthlyCount = await applications.countDocuments({
    userId: String(req.user._id),
    appliedAt: { $gte: monthStart().toISOString() },
  });
  if (monthlyCount >= PLANS[plan].applicationsPerMonth) {
    return res.status(403).send({ message: `Your ${PLANS[plan].label} plan allows ${PLANS[plan].applicationsPerMonth} applications this month` });
  }

  const fields = pick(req.body || {}, [
    'email', 'jobTitle', 'companyName', 'jobType', 'isRemote', 'location',
    'minSalary', 'maxSalary', 'salaryFrequency', 'deadline', 'appliedAt', 'coverLetter',
  ]);
  const doc = {
    ...fields,
    jobId: idString(job._id),
    userId: String(req.user._id),
    email: fields.email || req.user.email,
    appliedAt: fields.appliedAt || new Date().toISOString(),
    status: 'applied',
    archived: false,
  };
  const result = await applications.insertOne(doc);
  await jobs.updateOne(byId(job._id), { $inc: { applicants: 1 } });
  res.send({ ...result, insertedId: idString(result.insertedId) });
}));

app.patch('/applications/:id', verifyToken, handle(async (req, res) => {
  const appDoc = await applications.findOne(byId(req.params.id));
  if (!appDoc) return res.status(404).send({ message: 'Application not found' });

  const body = req.body || {};
  const hasStatus = Object.prototype.hasOwnProperty.call(body, 'status');
  const hasArchived = Object.prototype.hasOwnProperty.call(body, 'archived');
  if (!hasStatus && !hasArchived) {
    return res.status(400).send({ message: 'No application changes provided' });
  }

  const isApplicant = idString(appDoc.userId) === idString(req.user._id);
  const job = appDoc.jobId ? await jobs.findOne(byId(appDoc.jobId)) : null;
  const canManageStatus = await ownsJob(req.user, job);

  if (hasStatus && !canManageStatus) {
    return res.status(403).send({ message: 'Forbidden' });
  }
  if (hasArchived && !isApplicant && !isAdmin(req.user)) {
    return res.status(403).send({ message: 'Forbidden' });
  }

  const changes = {};
  if (hasStatus) {
    if (!APPLICATION_STATUSES.includes(body.status)) {
      return res.status(400).send({ message: 'Invalid application status' });
    }
    changes.status = body.status;
  }
  if (hasArchived) changes.archived = Boolean(body.archived);

  const result = await applications.updateOne(byId(req.params.id), { $set: changes });

  if (hasStatus) {
    // Email delivery is intentionally a no-op until an email provider is configured.
    console.log(`[notification] Application ${idString(appDoc._id)} status changed to ${body.status}`);
  }
  res.send(result);
}));

/* ------------------------------------------------------------ saved jobs -- */

app.get('/saved-jobs', verifyToken, verifySeeker, handle(async (req, res) => {
  const docs = await savedJobs.aggregate([
    { $match: { userId: String(req.user._id) } },
    { $sort: { savedAt: -1 } },
    {
      $lookup: {
        from: 'jobs',
        localField: 'jobId',
        foreignField: '_id',
        as: 'job',
      },
    },
    { $unwind: { path: '$job', preserveNullAndEmptyArrays: true } },
  ]).toArray();

  res.send(docs.map((doc) => ({
    ...clean(doc),
    job: doc.job ? clean(doc.job) : null,
  })));
}));

app.post('/saved-jobs', verifyToken, verifySeeker, handle(async (req, res) => {
  const jobId = String(req.body?.jobId || '');
  if (!jobId) return res.status(400).send({ message: 'Job ID is required' });
  const job = await jobs.findOne(byId(jobId));
  if (!job) return res.status(404).send({ message: 'Job not found' });

  const existing = await savedJobs.findOne({ userId: String(req.user._id), jobId });
  if (existing) return res.send({ insertedId: idString(existing._id), alreadySaved: true });

  const plan = userPlan(req.user);
  const count = await savedJobs.countDocuments({ userId: String(req.user._id) });
  if (count >= PLANS[plan].savedJobs) {
    return res.status(403).send({ message: `Your ${PLANS[plan].label} plan allows ${PLANS[plan].savedJobs} saved jobs` });
  }

  const result = await savedJobs.insertOne({
    userId: String(req.user._id),
    jobId,
    savedAt: new Date().toISOString(),
  });
  res.send({ ...result, insertedId: idString(result.insertedId) });
}));

app.delete('/saved-jobs/:jobId', verifyToken, verifySeeker, handle(async (req, res) => {
  const result = await savedJobs.deleteOne({ userId: String(req.user._id), jobId: req.params.jobId });
  res.send(result);
}));

/* --------------------------------------------------------------- payments -- */

const paymentCatalog = (plan) => PLANS[plan] || null;

app.post('/payments/checkout-session', verifyToken, handle(async (req, res) => {
  if (!stripe) return res.status(500).send({ message: 'STRIPE_SECRET_KEY is not configured' });

  const plan = req.body?.plan;
  if (!paymentCatalog(plan)) return res.status(400).send({ message: 'Invalid plan' });
  if (PLANS[plan].price === 0) return res.status(400).send({ message: 'The Starter plan is free' });

  const origin = process.env.CLIENT_URL || `http://localhost:${process.env.CLIENT_PORT || 3000}`;
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer_email: req.user.email,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: PLANS[plan].price * 100,
        product_data: { name: `Hireloop ${PLANS[plan].label} Plan`, description: 'Access to all features' },
      },
    }],
    metadata: { userId: String(req.user._id), plan, role: req.user.role },
    success_url: `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/checkout?canceled=1&plan=${plan}`,
  });
  res.send({ url: session.url });
}));

app.post('/payments/checkout-verify', verifyToken, handle(async (req, res) => {
  if (!stripe) return res.status(500).send({ message: 'STRIPE_SECRET_KEY is not configured' });
  const sessionId = req.body?.sessionId;
  if (!sessionId) return res.send({ success: false, message: 'Session ID is required' });

  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['line_items'] });
  if (session.status !== 'complete' || session.payment_status !== 'paid') {
    return res.send({ success: false, message: 'Payment verification failed' });
  }

  const metadata = session.metadata || {};
  if (idString(metadata.userId) !== idString(req.user._id)) {
    return res.status(403).send({ message: 'Session does not belong to this user' });
  }
  if (!paymentCatalog(metadata.plan)) return res.status(400).send({ message: 'Invalid plan in session' });

  const existing = await payments.findOne({ sessionId });
  if (existing) {
    return res.send({
      success: true,
      message: 'Payment already verified',
      payment: publicPayment(existing),
    });
  }

  const amount = (session.amount_total || 0) / 100;
  const payment = {
    sessionId,
    status: session.status,
    payment_status: session.payment_status,
    customer_email: session.customer_email || req.user.email,
    userId: String(req.user._id),
    plan: metadata.plan,
    role: metadata.role || req.user.role,
    amount,
    currency: (session.currency || 'usd').toUpperCase(),
    payment_intent: idString(session.payment_intent),
    payment_date: new Date().toISOString(),
  };
  const result = await payments.insertOne(payment);
  await users.updateOne(byId(req.user._id), { $set: { plan: metadata.plan, premium: true } });

  res.send({ success: true, result, payment: publicPayment({ ...payment, _id: result.insertedId }) });
}));

function publicPayment(doc) {
  return {
    _id: idString(doc._id),
    sessionId: doc.sessionId,
    userId: idString(doc.userId),
    email: doc.customer_email || doc.email,
    plan: doc.plan,
    role: doc.role,
    amount: doc.amount,
    currency: doc.currency,
    status: doc.payment_status === 'paid' ? 'paid' : doc.status,
    createdAt: doc.payment_date || doc.createdAt,
    transactionId: idString(doc.payment_intent) || doc.sessionId,
  };
}

app.get('/payments', verifyToken, handle(async (req, res) => {
  const query = isAdmin(req.user) ? {} : { userId: String(req.user._id) };
  const docs = await payments.find(query).sort({ payment_date: -1 }).toArray();
  res.send(docs.map(publicPayment));
}));

app.get('/payments/summary', verifyToken, verifyAdmin, handle(async (req, res) => {
  const docs = await payments.find({}).toArray();
  const paid = docs.filter((doc) => doc.payment_status === 'paid');
  const monthStartISO = monthStart().toISOString();
  res.send({
    totalRevenue: paid.reduce((sum, doc) => sum + (doc.amount || 0), 0),
    monthlyRevenue: paid
      .filter((doc) => (doc.payment_date || '') >= monthStartISO)
      .reduce((sum, doc) => sum + (doc.amount || 0), 0),
    activeSubscriptions: paid.length,
  });
}));

app.listen(port, () => console.log(`hire loop is running on port ${port}`));

export default app;
