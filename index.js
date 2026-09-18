require('dotenv').config();
const express = require('express');
const multer = require('multer');
const csv = require('csv-parser');
const fs = require('fs');
const axios = require('axios');
const scoring = require('./scoringLogic');
const mongoose=require('mongoose')
const adminRoutes=require('./routes/admin')
const userRoutes=require('./routes/user')
const paymentRoutes=require('./routes/payment')
const invoiceRoutes=require('./routes/invoice')
const bulkuploadRoutes=require('./routes/bulkUpload')
const prehireRoutes=require('./routes/prehire')
const {middleware}=require('./util/middleware')

const xlsx = require('xlsx')
const cors=require('cors');
const usermodel = require('./user');


const app = express();
const upload = multer({ dest: '/tmp/public/files/uploads' });

app.use(express.json());
app.use(cors())


mongoose.connect('mongodb+srv://dawar:dawar@cluster0.svmizih.mongodb.net/');

// mongoose.connect('mongodb+srv://dawar:dawar@cluster0.svmizih.mongodb.net/');
// mongoose.connect('mongodb://127.0.0.1/ret');


const enrichProgress = new Map();
function updateEnrichProgress(progressId, message, status = 'running') {
  if (!progressId) return;
  const current = enrichProgress.get(progressId) || {
    status: 'running',
    steps: [],
  };
  current.status = status;
  current.steps.push({
    message,
    time: new Date().toISOString(),
  });
  enrichProgress.set(progressId, current);
  // Remove completed jobs after 10 minutes.
  if (status === 'completed' || status === 'failed') {
    setTimeout(() => {
      enrichProgress.delete(progressId);
    }, 10 * 60 * 1000);
  }
}
// The frontend polls this endpoint while /api/enrich is running.
app.get('/api/enrich-progress/:progressId', middleware, (req, res) => {
  const progress = enrichProgress.get(req.params.progressId);
  if (!progress) {
    return res.status(404).json({
      status: 'waiting',
      steps: [],
    });
  }
  return res.json(progress);
});

  // mongoose.connect('mongodb+srv://dawar:dawar@cluster0.51eap22.mongodb.net');

function cleanup(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      console.log(`Cleaned up temporary file: ${filePath}`);
    }
  } catch (err) {
    console.error('Error cleaning up file:', err);
  }
}

const refundCreditsIfAllDuplicates = async () => {
  if (creditsUsed && parseFloat(creditsUsed) > 0) {
    await usermodel.findByIdAndUpdate(
      req.user._id,
      { $inc: { credits: parseFloat(creditsUsed) } }
    );
    console.log('Credits refunded — all records were duplicates');
  }
};


app.use('/api',adminRoutes)
app.use('/api',userRoutes)
app.use('/api',prehireRoutes)
app.use('/api',paymentRoutes)
app.use('/api',invoiceRoutes)    
app.use('/api',bulkuploadRoutes)
app.post('/api/enrich', upload.single('employeeFile'), middleware, async (req, res) => {
  let filePath;
  const progressId = req.body?.progressId;

  const reportScoringProgress = (message) => {
    updateEnrichProgress(
      progressId,
      `[Scoring Logic] ${message}`
    );
  };


  try {
    if (!req.file) {
      updateEnrichProgress(progressId, 'No file was uploaded', 'failed');
      return res.status(400).json({ error: 'No file uploaded' });
    }

    filePath = req.file.path;

    updateEnrichProgress(
      progressId,
      `Received file: ${req.file.originalname}`
    );

    const { creditsUsed, paymentIntentId, recordCount } = req.body;

    updateEnrichProgress(progressId, 'Verifying account and available credits');
    let user = await usermodel.findOne({ _id: req.user._id });

    if (user.credits < creditsUsed) {
      updateEnrichProgress(
        progressId,
        'Insufficient credits',
        'failed'
      );
    
      return res.status(400).json({ error: 'Insufficient credits' });
    }
    
    updateEnrichProgress(progressId, 'Account and credits verified');


    console.log('Credits to deduct:', creditsUsed);

    if (creditsUsed && parseFloat(creditsUsed) > 0) {
      const updatedUser = await usermodel.findByIdAndUpdate(
        req.user._id,
        { $inc: { credits: -(parseFloat(creditsUsed)) } },
        { new: true }
      );
      console.log('Credits after deduction:', updatedUser.credits);
    }

    const mapResults = (results, startIndex = 0) => results.map((emp, index) => ({
      ...emp,
      employeeNumber: emp.employeeNumber || emp['Employee Number'] || (startIndex + index + 1),
      categoryScores: {
        'finances': emp.categoryScores?.['finances'] || 0,
        'work life': emp.categoryScores?.['work life'] || 0,
        'schedule': emp.categoryScores?.['schedule'] || 0,
        'family': emp.categoryScores?.['family'] || 0,
      },
      totalScore: emp.overallScore || 0,
      jobClass: emp.job_title || emp['Job Class'] || 'N/A',
      department: emp.department || 'N/A',
      hireDate: emp.hireDate || emp.last_hire_date || 'N/A',
      termDate: emp.termDate || emp.termination_date || '',
      retentionScore: emp.retentionScore || 0,
      rightFitCandidate: emp.rightFitCandidate ?? (emp.retentionScore || 0) >= 20,
      // NEW: carry through whatever financial inputs the source row/DB record
      // actually has, so FinancialImpactDashboard isn't 100% benchmark-driven.
      // Any field left undefined here correctly falls back to benchmark in
      // financialCalculations.js via hasClientValue().
      financials: {
        replacementCost: parseFloat(emp['Replacement Cost']) || emp.financials?.replacementCost || undefined,
        vacancyDays: parseFloat(emp['Vacancy Days']) || emp.financials?.vacancyDays || undefined,
        dailyLoadedLaborCost: parseFloat(emp['Daily Loaded Labor Cost']) || emp.financials?.dailyLoadedLaborCost || undefined,
        overtimeOrContractCost: parseFloat(emp['Overtime Cost']) || emp.financials?.overtimeOrContractCost || undefined,
        productivityDisruptionCost: parseFloat(emp['Productivity Disruption Cost']) || emp.financials?.productivityDisruptionCost || undefined,
        annualSalary: parseFloat(emp['Annual Salary']) || parseFloat(emp['Salary']) || emp.financials?.annualSalary || undefined,
        calibratedExitProbability: typeof emp.financials?.calibratedExitProbability === 'number'
          ? emp.financials.calibratedExitProbability
          : undefined,
      },
    }));

    // const mapResults = (results, startIndex = 0) => results.map((emp, index) => ({
    //   ...emp,
    //   employeeNumber: emp.employeeNumber || emp['Employee Number'] || (startIndex + index + 1),
    //   categoryScores: {
    //     'finances': emp.categoryScores?.['finances'] || 0,
    //     'work life': emp.categoryScores?.['work life'] || 0,
    //     'schedule': emp.categoryScores?.['schedule'] || 0,
    //     'family': emp.categoryScores?.['family'] || 0,
    //   },
    //   totalScore: emp.overallScore || 0,
    //   jobClass: emp.job_title || emp['Job Class'] || 'N/A',
    //   department: emp.department || 'N/A',
    //   hireDate: emp.hireDate || emp.last_hire_date || 'N/A',
    //   termDate: emp.termDate || emp.termination_date || '',
    //   retentionScore: emp.retentionScore || 0,
    //   rightFitCandidate: emp.rightFitCandidate ?? (emp.retentionScore || 0) >= 20,
    // }));

    const inputFileName = req.file.originalname;
    const fileExt = req.file.originalname.split('.').pop().toLowerCase();
    const employees = [];
    const isPreHire = req.body.isPreHire === 'true';

    if (fileExt === 'csv') {
      updateEnrichProgress(progressId, 'Reading CSV file');
    
      fs.createReadStream(filePath)
        .pipe(csv())
      .on('data', (row) => employees.push(row))
      .on('end', async () => {
        try {
          updateEnrichProgress(
            progressId,
            `Parsed ${employees.length} ${isPreHire ? 'candidate' : 'employee'} records`
          );
      
          updateEnrichProgress(
            progressId,
            isPreHire
              ? 'Running pre-hire validation and scoring'
              : 'Running current staff scoring'
          );
      
          const { results, passcode } = isPreHire
  ? await scoring.processPreHireCandidates(
      employees,
      req.user,
      inputFileName,
      recordCount,
      reportScoringProgress
    )
  : await scoring.processEmployees(
      employees,
      req.user,
      inputFileName,
      recordCount,
      reportScoringProgress
    );

      
          updateEnrichProgress(progressId, 'Scoring and database processing completed');
          cleanup(filePath);
          if (results.length === 0) {
            return res.status(400).json({ error: 'Something went wrong please try again' });
          }
          const mappedResults = mapResults(results);

          updateEnrichProgress(
            progressId,
            `Prepared ${mappedResults.length} results for the client`,
            'completed'
          );
          
          return res.json({
            results: mappedResults,
            passcode,
          });
        } catch (error) {
          cleanup(filePath);
          console.error('Error processing CSV file:', error);
          if (error.name === 'PreHireValidationError') {
            return res.status(400).json({ error: error.message });
          }
          return res.status(500).json({ error: 'Error processing file' });
        }
      })
      .on('error', (error) => {
        cleanup(filePath);
        console.error('Error reading CSV stream:', error);
        return res.status(500).json({ error: 'Error reading file' });
      });
    } else if (fileExt === 'xlsx') {
      updateEnrichProgress(progressId, 'Reading Excel file');

      const workbook = xlsx.readFile(filePath);
      const sheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[sheetName];
      const data = xlsx.utils.sheet_to_json(worksheet);
      updateEnrichProgress(
        progressId,
        `Parsed ${data.length} ${isPreHire ? 'candidate' : 'employee'} records`
      );
      
      updateEnrichProgress(
        progressId,
        isPreHire
          ? 'Running pre-hire validation and scoring'
          : 'Running current staff scoring'
      );
      const { results, passcode } = isPreHire
      ? await scoring.processPreHireCandidates(
          data,
          req.user._id,
          inputFileName,
          recordCount,
          reportScoringProgress
        )
      : await scoring.processEmployees(
          data,
          req.user._id,
          inputFileName,
          recordCount,
          reportScoringProgress
        );

        updateEnrichProgress(progressId, 'Scoring and database processing completed');
      cleanup(filePath);
      if (results.length === 0) {
        return res.status(400).json({ error: 'Something went wrong please try again' });
      }
      const mappedResults = mapResults(results);

      updateEnrichProgress(
        progressId,
        `Prepared ${mappedResults.length} results for the client`,
        'completed'
      );
      
      return res.json({
        results: mappedResults,
        passcode,
      });
    } else {
      cleanup(filePath);
      res.status(400).json({ error: 'Unsupported file type' });
    }
    
  } catch (error) {
    updateEnrichProgress(progressId, 'Backend processing failed', 'failed');
    cleanup(filePath);
  console.error('Error processing file:', error);
  if (error.name === 'PreHireValidationError') {
    return res.status(400).json({ error: error.message });
  }
  res.status(500).json({ error: 'Error processing file' });
  }
});
app.listen(5000, () => console.log('Server running on port 5000'));