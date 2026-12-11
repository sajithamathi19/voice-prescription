package com.scriptmd;

import com.scriptmd.model.Prescription;
import com.scriptmd.repository.PrescriptionRepository;
import com.scriptmd.service.PrescriptionService;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;

import static org.junit.jupiter.api.Assertions.*;

class AppTest {

    private final PrescriptionService service = new PrescriptionService(Mockito.mock(PrescriptionRepository.class));

    private Prescription sample() {
        Prescription p = new Prescription();
        p.setPatientId(7L);
        p.setPatientName("Test Patient");
        p.setDoctorName("Dr. Test");
        p.setMedicine("Amoxicillin 500 MG");
        p.setFrequency("twice daily");
        p.setDuration("7 days");
        p.setDiagnosis("Sinusitis");
        return p;
    }

    @Test
    void pdfIsAValidPdfDocument() throws Exception {
        byte[] pdf = service.generatePdf(sample());
        assertTrue(pdf.length > 500);
        assertEquals("%PDF", new String(pdf, 0, 4));
    }

    @Test
    void pdfWorksBeforeTheRowIsPersisted() throws Exception {
        Prescription p = sample();
        p.setCreatedAt(null);
        assertDoesNotThrow(() -> service.generatePdf(p));
    }

    @Test
    void saveRejectsAMissingPatient() {
        Prescription p = sample();
        p.setPatientId(null);
        assertThrows(IllegalArgumentException.class, () -> service.save(p));
    }

    @Test
    void saveRejectsAnEmptyMedicine() {
        Prescription p = sample();
        p.setMedicine("  ");
        assertThrows(IllegalArgumentException.class, () -> service.save(p));
    }
}
