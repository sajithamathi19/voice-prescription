package com.scriptmd.model;

import jakarta.persistence.*;
import java.time.LocalDateTime;

@Entity
@Table(name = "prescriptions")
public class Prescription {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    // Patient ID is the identity. Two patients can share a name.
    private Long patientId;
    private Long doctorId;
    private String patientName;
    private String doctorName;

    @Column(columnDefinition = "TEXT")
    private String symptoms;

    @Column(columnDefinition = "TEXT", nullable = false)
    private String medicine;

    private String dosage;
    private String duration;
    private String frequency;

    @Column(columnDefinition = "TEXT")
    private String diagnosis;

    @Column(columnDefinition = "TEXT")
    private String allergies;

    @Column(columnDefinition = "TEXT")
    private String doctorNotes;

    @Column(columnDefinition = "TEXT")
    private String followUp;

    // Per-medicine name, dose, frequency and duration as JSON, written by the gateway.
    @Column(columnDefinition = "TEXT")
    private String medicinesJson;

    @Column(columnDefinition = "TEXT")
    private String originalText;

    private LocalDateTime createdAt;

    @PrePersist
    protected void onCreate() {
        this.createdAt = LocalDateTime.now();
    }

    public Long getId() { return id; }
    public Long getPatientId() { return patientId; }
    public void setPatientId(Long patientId) { this.patientId = patientId; }
    public Long getDoctorId() { return doctorId; }
    public void setDoctorId(Long doctorId) { this.doctorId = doctorId; }
    public String getPatientName() { return patientName; }
    public void setPatientName(String n) { this.patientName = n; }
    public String getDoctorName() { return doctorName; }
    public void setDoctorName(String n) { this.doctorName = n; }
    public String getSymptoms() { return symptoms; }
    public void setSymptoms(String s) { this.symptoms = s; }
    public String getMedicine() { return medicine; }
    public void setMedicine(String m) { this.medicine = m; }
    public String getDosage() { return dosage; }
    public void setDosage(String d) { this.dosage = d; }
    public String getDuration() { return duration; }
    public void setDuration(String d) { this.duration = d; }
    public String getFrequency() { return frequency; }
    public void setFrequency(String f) { this.frequency = f; }
    public String getDiagnosis() { return diagnosis; }
    public void setDiagnosis(String d) { this.diagnosis = d; }
    public String getAllergies() { return allergies; }
    public void setAllergies(String a) { this.allergies = a; }
    public String getDoctorNotes() { return doctorNotes; }
    public void setDoctorNotes(String n) { this.doctorNotes = n; }
    public String getFollowUp() { return followUp; }
    public void setFollowUp(String f) { this.followUp = f; }
    public String getMedicinesJson() { return medicinesJson; }
    public void setMedicinesJson(String m) { this.medicinesJson = m; }
    public String getOriginalText() { return originalText; }
    public void setOriginalText(String t) { this.originalText = t; }
    public LocalDateTime getCreatedAt() { return createdAt; }
    public void setCreatedAt(LocalDateTime t) { this.createdAt = t; }
}
