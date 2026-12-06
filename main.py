from fastapi import FastAPI, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel
from typing import List
import pandas as pd
import numpy as np
import joblib
import sqlite3
import json
import io
import gc

app = FastAPI(title="Campaign Manager ML + SQL API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

MAX_DISPLAY_ROWS = 2000  # Top 2,000 ranked leads returned to browser for instant UI rendering


def get_db_connection():
    conn = sqlite3.connect("bank_campaign.db", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS campaign_leads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id TEXT,
            age INTEGER,
            job TEXT,
            balance REAL,
            housing TEXT,
            poutcome TEXT,
            probability REAL,
            priority TEXT,
            segment TEXT,
            explainability_json TEXT
        )
    """)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS selected_campaign_leads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id TEXT,
            age INTEGER,
            job TEXT,
            balance REAL,
            housing TEXT,
            poutcome TEXT,
            probability REAL,
            priority TEXT,
            segment TEXT
        )
    """)
    conn.commit()
    cursor.close()
    conn.close()


init_db()

# Load Trained Random Forest Model
artifacts = joblib.load("model_artifacts.pkl")
model = artifacts["model"]
scaler = artifacts["scaler"]
numeric_features = artifacts["numeric_features"]
encoded_columns = artifacts["encoded_columns"]
selected_features = artifacts["selected_features"]


def generate_explainability(row):
    reasons = []
    if row["poutcome"] == "success":
        reasons.append({"factor": "Previous Successful Campaign", "impact": "+34%", "type": "positive"})
    elif row["poutcome"] == "failure":
        reasons.append({"factor": "Prior Campaign Rejection", "impact": "-11%", "type": "negative"})
    else:
        reasons.append({"factor": "New / Untapped Lead (No Prior Contact)", "impact": "+4%", "type": "neutral"})

    if row["balance"] >= 10000:
        reasons.append({"factor": f"High Account Balance (${row['balance']:,.0f})", "impact": "+22%", "type": "positive"})
    elif row["balance"] >= 2500:
        reasons.append({"factor": f"Healthy Liquidity (${row['balance']:,.0f})", "impact": "+10%", "type": "positive"})
    else:
        reasons.append({"factor": f"Low Account Balance (${row['balance']:,.0f})", "impact": "-9%", "type": "negative"})

    if row["housing"] == "no":
        reasons.append({"factor": "Debt-Free (No Housing Loan)", "impact": "+14%", "type": "positive"})
    else:
        reasons.append({"factor": "Active Housing Loan Liability", "impact": "-8%", "type": "negative"})

    if row["job"] in ["retired", "student", "management"]:
        reasons.append({"factor": f"High-Propensity Segment ({row['job'].title()})", "impact": "+12%", "type": "positive"})
    if row["age"] >= 55 or row["age"] <= 26:
        reasons.append({"factor": f"Prime Term-Deposit Age Bracket ({row['age']} yrs)", "impact": "+9%", "type": "positive"})

    return reasons


def assign_priority(prob_percent):
    if prob_percent >= 65.0:
        return "High Priority"
    elif prob_percent >= 40.0:
        return "Medium Priority"
    else:
        return "Low Priority"


def assign_segment(poutcome, prob, balance):
    if prob < 0.40:
        return "Low-Probability Customers"
    elif poutcome == "success":
        return "Previous Campaign Responders"
    elif prob >= 0.65 and balance >= 3000:
        return "High-Value Potential"
    else:
        return "New Prospective Customers"


@app.post("/api/score-csv")
async def score_csv(file: UploadFile = File(...)):
    contents = await file.read()
    sep = ";" if b";" in contents[:500] else ","
    df = pd.read_csv(io.BytesIO(contents), sep=sep)
    del contents
    gc.collect()

    for col in selected_features:
        if col not in df.columns:
            return {"error": f"Missing required column: {col}"}

    df_clean = df[selected_features].dropna().reset_index(drop=True)
    del df
    gc.collect()

    total_count = len(df_clean)
    df_clean["customer_id"] = [f"CUST-{1001 + i}" for i in range(total_count)]

    # Memory-safe batch prediction (5,000 rows per batch)
    batch_size = 5000
    all_probs = np.empty(total_count, dtype=np.float32)

    for start in range(0, total_count, batch_size):
        end = min(start + batch_size, total_count)
        chunk = df_clean.iloc[start:end][selected_features]
        X_chunk = pd.get_dummies(chunk).reindex(columns=encoded_columns, fill_value=0)
        X_chunk[numeric_features] = scaler.transform(X_chunk[numeric_features])
        all_probs[start:end] = model.predict_proba(X_chunk)[:, 1]
        del X_chunk
        gc.collect()

    df_clean["probability"] = np.round(all_probs * 100, 2)
    df_clean = df_clean.sort_values(by="probability", ascending=False).reset_index(drop=True)

    # Vectorized priority & segment assignment
    probs_arr = df_clean["probability"].values
    df_clean["priority"] = np.where(
        probs_arr >= 65.0, "High Priority",
        np.where(probs_arr >= 40.0, "Medium Priority", "Low Priority")
    )

    df_clean["segment"] = [
        assign_segment(pout, p / 100.0, bal)
        for pout, p, bal in zip(df_clean["poutcome"], probs_arr, df_clean["balance"])
    ]

    # Save ALL rows to SQLite in memory-safe chunks
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM campaign_leads")

    insert_query = """
        INSERT INTO campaign_leads
        (customer_id, age, job, balance, housing, poutcome, probability, priority, segment, explainability_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """

    top_df = df_clean.iloc[:MAX_DISPLAY_ROWS]
    records = []
    top_explain_map = {}

    for idx, row in top_df.iterrows():
        exp_list = generate_explainability(row)
        top_explain_map[row["customer_id"]] = json.dumps(exp_list)
        records.append({
            "rank": idx + 1,
            "customer_id": row["customer_id"],
            "age": int(row["age"]),
            "job": str(row["job"]),
            "balance": float(row["balance"]),
            "housing": str(row["housing"]),
            "poutcome": str(row["poutcome"]),
            "probability": float(row["probability"]),
            "priority": str(row["priority"]),
            "segment": str(row["segment"]),
            "explainability": exp_list
        })

    for start in range(0, total_count, batch_size):
        end = min(start + batch_size, total_count)
        sub = df_clean.iloc[start:end]
        db_chunk = [
            (
                cid, int(age), str(job), float(bal), str(hou), str(pout),
                float(prob), str(prio), str(seg), top_explain_map.get(cid, "[]")
            )
            for cid, age, job, bal, hou, pout, prob, prio, seg in zip(
                sub["customer_id"], sub["age"], sub["job"], sub["balance"],
                sub["housing"], sub["poutcome"], sub["probability"], sub["priority"], sub["segment"]
            )
        ]
        cursor.executemany(insert_query, db_chunk)

    conn.commit()
    cursor.close()
    conn.close()
    del df_clean
    gc.collect()

    return {
        "total_customers": total_count,
        "saved_to_db": True,
        "customers": records
    }


@app.get("/api/leads")
def get_leads_from_db():
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT COUNT(*) FROM campaign_leads")
    total_count = cursor.fetchone()[0]

    cursor.execute(f"SELECT * FROM campaign_leads ORDER BY probability DESC LIMIT {MAX_DISPLAY_ROWS}")
    rows = cursor.fetchall()
    cursor.close()
    conn.close()

    records = []
    for idx, r in enumerate(rows):
        records.append({
            "rank": idx + 1,
            "customer_id": r["customer_id"],
            "age": r["age"],
            "job": r["job"],
            "balance": r["balance"],
            "housing": r["housing"],
            "poutcome": r["poutcome"],
            "probability": r["probability"],
            "priority": r["priority"],
            "segment": r["segment"],
            "explainability": json.loads(r["explainability_json"])
        })

    return {
        "total_customers": total_count,
        "customers": records
    }


class LeadItem(BaseModel):
    customer_id: str
    age: int
    job: str
    balance: float
    housing: str
    poutcome: str
    probability: float
    priority: str
    segment: str


@app.post("/api/save-selected-leads")
def save_selected_leads(leads: List[LeadItem]):
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM selected_campaign_leads")
    query = """
        INSERT INTO selected_campaign_leads 
        (customer_id, age, job, balance, housing, poutcome, probability, priority, segment)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    """
    rows = [
        (l.customer_id, l.age, l.job, l.balance, l.housing, l.poutcome, l.probability, l.priority, l.segment)
        for l in leads
    ]
    cursor.executemany(query, rows)
    conn.commit()
    cursor.close()
    conn.close()
    return {"saved": len(rows)}


# Serve Frontend Dashboard directly on Render
@app.get("/")
def serve_home():
    return FileResponse("index.html")


app.mount("/", StaticFiles(directory="."), name="static")
